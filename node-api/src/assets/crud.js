import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import mime from 'mime-types'
import { readSnapshot } from '../database.js'
import { containsPattern } from '../sql-pattern.js'
import { columnTextError, textError } from '../mysql-text.js'
import { throttle } from '../identity/common.js'
import { serialize, serializePage, syncMetaResources } from '../scenes/models.js'
import { spacePage } from '../scenes/space-relations.js'
import { decoded as decodePhp } from '../scenes/canonical.js'
import { requireManagement, subtitlesEnabled } from './access.js'
import { compactData, decoded, file, format, phototype, pick, resource, space, withSubtitleAvailability } from './models.js'
import { pageRelations } from './page-relations.js'
import { deleteUnusedLockedFiles, removeUnusedResourceFiles } from './resource-file-cleanup.js'
import { initialize } from './initialization.js'
import { placementErrors } from '../scenes/dependencies.js'
import { storagePath } from './storage.js'
import { storageAddress } from './storage-address.js'
import { fileRules, validateAssetJson, validateFields } from './validation.js'
import { fileLinkWrite, currentFile } from './file-link-write.js'
import { fileReferences } from './file-references.js'

const models = {
  file: {
    table: 'file', render: file, owner: 'user_id', ...fileRules
  },
  resource: {
    table: 'resource', render: resource, owner: 'author_id', required: ['name', 'type', 'file_id'],
    text: ['name', 'type', 'uuid'], numbers: ['file_id', 'image_id'], json: ['info'], unique: ['uuid'],
    search: 'ResourceSearch', exact: ['id', 'author_id', 'created_at', 'file_id', 'image_id'],
    like: ['name', 'type', 'info']
  },
  space: {
    table: 'space', render: space, owner: 'user_id', required: ['name', 'mesh_id'],
    text: ['name'], numbers: ['mesh_id', 'image_id', 'file_id'], json: ['data']
  },
  prefab: {
    table: 'meta', render: (ctx, row, query) => serialize(ctx, 'meta', row, query), owner: 'author_id',
    text: ['title', 'uuid'], numbers: ['image_id'], json: ['info', 'data', 'events'], unique: ['uuid'],
    search: 'MetaSearch', exact: ['id', 'author_id', 'updater_id', 'created_at', 'updated_at', 'prefab', 'image_id'],
    like: ['title', 'info', 'data']
  },
  phototype: {
    table: 'phototype', render: phototype, owner: 'author_id', required: ['title'],
    text: ['title', 'type', 'uuid'], numbers: ['image_id', 'resource_id'], json: ['data', 'schema'], unique: ['uuid', 'type'],
    search: 'PhototypeSearch', exact: ['id', 'author_id', 'created_at', 'updated_at', 'image_id', 'updater_id'],
    like: ['title', 'data', 'uuid']
  }
}
const isSubtitle = value => String(value).trim().toLowerCase() === 'subtitle'
const scalar = value => ['string', 'number'].includes(typeof value)
const quote = name => '\x60' + name + '\x60'

async function byType(ctx) {
  if (ctx.query.type == null) ctx.error(400, '缺少参数：type')
  if (typeof ctx.query.type !== 'string') ctx.error(400, '"type"参数接收到无效的数据。')
  const row = await ctx.db.one('SELECT * FROM phototype WHERE type=? LIMIT 1', [ctx.query.type])
  if (!row) ctx.error(400, "Phototype with type '" + ctx.query.type + "' not found.")
  return phototype(ctx, row, { fields: 'id,data,title', expand: 'resource' })
}

function pageOrder(model, sort) {
  // SpaceController has a fixed primary order. Elsewhere preserve all
  // supported sort keys, breaking ties only after the final requested key.
  if (model.table === 'space') return 'id DESC'
  const sortable = ['id', 'created_at', model.owner, ...model.text, ...model.numbers, ...(model.json ?? []), ...(model.exact ?? [])]
  const order = new Map()
  for (const key of String(sort ?? '').split(',')) {
    const field = key.replace(/^-/, '')
    if (sortable.includes(field) && !order.has(field)) order.set(field, key.startsWith('-') ? 'DESC' : 'ASC')
  }
  if (!order.has('id')) order.set('id', [...order.values()].at(-1) ?? 'ASC')
  return [...order].map(([field, direction]) => quote(field) + ' ' + direction).join(',')
}

async function listing(ctx, model) {
  const where = []
  const args = []
  const { table, owner, search, render } = model
  // Yii registers the external ActiveController index before actionIndex.
  // guard() has already required the file list route through RBAC. Its
  // inventory is global, while file mutation still requires ownership.
  if (['resource', 'space'].includes(table)) {
    where.push(owner + '=?')
    args.push(ctx.user.id)
  }
  if (table === 'meta') where.push('prefab=1')
  if (table === 'resource') {
    const { type } = ctx.query
    if (typeof type === 'string') {
      if (isSubtitle(type)) await requireManagement(ctx)
      where.push('type=?')
      args.push(type)
    } else {
      where.push("(type<>'subtitle' OR type IS NULL)")
    }
  }
  if (search) {
    const filter = ctx.query[search] ?? {}
    for (const field of [...model.exact, ...model.like]) {
      const value = filter[field]
      if (!scalar(value) || value === '') continue
      const like = model.like.includes(field)
      where.push(quote(field) + (like ? ' LIKE ?' : '=?'))
      args.push(like ? containsPattern(value) : value)
    }
  }
  const from = ' FROM ' + table + (where.length ? ' WHERE ' + where.join(' AND ') : '')
  const { total } = await ctx.db.one('SELECT COUNT(*) AS total' + from, args)
  const { limit, offset } = ctx.paginate(Number(total))
  const rows = await ctx.db.query('SELECT *' + from + ' ORDER BY ' + pageOrder(model, ctx.query.sort) +
    ' LIMIT ? OFFSET ?', [...args, limit, offset])
  if (table === 'meta') return serializePage(ctx, table, rows, { detail:true })
  if (table === 'space') return spacePage(ctx, rows)
  if (table === 'resource') await withSubtitleAvailability(ctx, rows)
  const relations = await pageRelations(ctx.db, table, rows, ctx.query)
  return Promise.all(rows.map(row => render(ctx, row, ctx.query, relations)))
}

async function fileAccess(ctx, row, create) {
  const local = storageAddress(ctx.env, row.url)
  const subtitle = local.path.startsWith('/subtitles/') ||
    (['raw', 'store'].includes(local.bucket) && local.key.startsWith('subtitles/'))
  if (String(row.key).startsWith('subtitles/') || (subtitle && !create)) ctx.error(403, '字幕文件由字幕资源接口维护。')
  if (subtitle) await requireManagement(ctx)
  if (!create && +row.user_id !== +ctx.user.id) ctx.error(403, 'You are not allowed to access this file')
}

async function find(ctx, model, write) {
  const { table } = model
  const id = ctx.params.id
  const row = await ctx.db.one('SELECT * FROM ' + table + ' WHERE id=?' +
    (table === 'meta' ? ' AND prefab=1' : '') + (write ? ' FOR UPDATE' : ''), [id])
  if (!row) {
    if (table === 'meta') ctx.error(404, 'Prefab not found')
    if (table === 'resource' && ctx.route !== 'v1/resource/delete') ctx.error(404, 'Resource not found')
    if (ctx.route === 'v1/file/update') ctx.error(404, 'File not found')
    ctx.error(404, 'Object not found: ' + id)
  }
  if (table === 'file' && write) await fileAccess(ctx, row, false)
  if (table === 'space' && +row.user_id !== +ctx.user.id) ctx.error(403, 'You do not have permission to access this space.')
  if (table === 'meta' && write && +row.author_id !== +ctx.user.id) ctx.error(403, 'You are not allowed to modify this prefab')
  if (table === 'resource') {
    if (isSubtitle(row.type)) {
      if (write) ctx.error(403, '请通过字幕资源接口管理该素材。')
      await requireManagement(ctx)
      if (+row.author_id !== +ctx.user.id) ctx.error(404, '字幕资源不存在。')
    }
    if (write && +row.author_id !== +ctx.user.id) ctx.error(403, 'You are not allowed to access this resource')
  }
  return row
}

function label(table, field) {
  if (table === 'space' && field === 'name') return '名字'
  if (table === 'phototype' && field === 'title') return '标题'
  return field[0].toUpperCase() + field.slice(1).replace('_id', ' ID')
}

// Retain the model's validation order when selecting its file references.
const fileFields = model => model.numbers.filter(key =>
  fileReferences.some(ref => ref.table === model.table && ref.column === key))

async function fieldErrors(db, model, row, values) {
  const errors = new Map()
  const { table, required, numbers, text } = model
  const invalid = (key, suffix) => {
    if (!errors.has(key)) errors.set(key, label(table, key) + suffix)
  }
  validateFields(row, { required, numbers }, invalid)
  for (const key of text) {
    if (errors.has(key) || row[key] == null) continue
    const issue = Object.hasOwn(values, key)
      ? await columnTextError(db, table, key, values[key]) : textError(row[key])
    if (issue) invalid(key, issue)
  }
  validateAssetJson(model, row, values, invalid)
  return { errors, invalid }
}

async function validate(ctx, model, row, values, previous, { errors, invalid }) {
  const { table, unique = [] } = model
  // Keep existing measurement errors for scalar input. Invalid objects
  // must not be normalized through a potentially lossy JSON conversion.
  if (table === 'resource' && (!errors.has('info') || typeof values.info !== 'object')) {
    const issue = initialize(values, previous)
    if (issue) errors.set('info', issue)
  }
  if (table === 'meta' && 'data' in values && !errors.has('data')) {
    const issues = await placementErrors(ctx.db, 'meta', values.data, previous?.data)
    if (issues.length) errors.set('data', issues)
  }
  for (const key of unique) {
    if (!row[key] || errors.has(key)) continue
    const conflict = await ctx.db.one('SELECT id FROM ' + table + ' WHERE ' + key + '=? AND id<>? LIMIT 1', [row[key], row.id ?? 0])
    if (conflict) invalid(key, '的值"' + row[key] + '"已经被占用了。')
  }
  const files = fileFields(model).filter(key => row[key] != null && row[key] !== '' && !errors.has(key))
  if (files.length) {
    const records = await ctx.db.query('SELECT id,user_id,file.key FROM file WHERE id IN (?) FOR SHARE', [files.map(key => row[key])])
    for (const key of files) {
      const match = records.find(r => +r.id === +row[key])
      if (table === 'resource' && +row[key] && (!match || +match.user_id !== +ctx.user.id || /^subtitles\//i.test(match.key))) {
        ctx.error(403, 'Resources may only use files owned by the current user')
      }
      const present = Object.hasOwn(values, key) ? currentFile(ctx, row[key], match) : !!match
      if (!present) invalid(key, '是无效的。')
    }
  }
  if (table === 'phototype' && row.resource_id != null && !errors.has('resource_id') &&
      !await ctx.db.one('SELECT id FROM resource WHERE id=?', [row.resource_id])) invalid('resource_id', '是无效的。')
  if (errors.size) {
    if (table === 'meta') return Object.fromEntries([...errors].map(([key, value]) => [key, Array.isArray(value) ? value : [value]]))
    ctx.status(422)
    return [...errors].map(([field, message]) => ({ field, message }))
  }
}

// Avoid fetching client-controlled external URLs to infer file metadata.
export async function fillFileAttributes(ctx, values) {
  const local = storageAddress(ctx.env, values.url)
  if (values.size == null && ['store', 'derived'].includes(local.bucket) && local.key) {
    if (local.malformed) ctx.error(400, '非法文件路径')
    const filePath = await storagePath(ctx, local.bucket, local.key)
    const info = await stat(filePath, { throwIfNoEntry: false })
    if (info?.isFile()) values.size = info.size
  }
  values.type ??= mime.lookup(values.filename || local.url?.pathname || '') || 'application/octet-stream'
  values.md5 ??= ''
  return values
}

async function deduplicate(ctx, row, invalidKey) {
  if (typeof row.key !== 'string') return
  const key = row.key.trim()
  // A trimmed key can still find an existing file even if the original
  // value is too long to insert into a new row.
  if (!key || (invalidKey && (key === row.key || await columnTextError(ctx.db, 'file', 'key', key)))) return
  const previous = await ctx.db.query('SELECT * FROM file WHERE user_id=? AND file.key=? ORDER BY id DESC',
    [ctx.user.id, key])
  const url = String(row.url ?? '').split('?')[0]
  const hit = previous.find(r => !url || url === String(r.url).split('?')[0])
  if (hit && !url) await fileAccess(ctx, hit, true)
  return hit
}

async function save(ctx, model, previous) {
  const { table, owner, render, json = [] } = model
  const values = pick(ctx.body, [...model.text, ...model.numbers, ...json])
  if (!previous) values[owner] = ctx.user.id
  if (owner === 'author_id') values.updater_id = ctx.user.id
  const row = { ...previous, ...values }
  if (table === 'file') await fileAccess(ctx, row, !previous)
  if (table === 'meta') values.prefab = 1
  if (table === 'resource') {
    if (isSubtitle(row.type)) ctx.error(403, '请通过字幕资源接口管理该素材。')
    if (!previous && !values.uuid) values.uuid = randomUUID()
  }
  if (table === 'space') {
    values.data = compactData(Object.hasOwn(values, 'data') ? values.data : decoded(row.data), row.image_id)
  }
  const fields = await fieldErrors(ctx.db, model, row, values)
  // Even looking up an unsupported file key can fail on older collations.
  if (table === 'file' && !previous) {
    const hit = await deduplicate(ctx, row, fields.errors.has('key'))
    if (hit) return render(ctx, hit, ctx.query)
  }
  const errors = await validate(ctx, model, row, values, previous, fields)
  if (errors) return errors
  if (table === 'space' && values.data && typeof values.data === 'object') {
    // Develop's Space::beforeValidate encodes arrays before Yii binds the
    // JSON column. Keep that scalar representation stable across updates.
    const data = decodePhp(JSON.stringify(values.data), true)
    values.data = JSON.stringify(data).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
  }
  if (!previous && table === 'file') {
    // Yii File::beforeInsert tries get_headers when either metadata item is
    // absent. A relative URL cannot supply headers and the insert fails.
    if ((values.size == null || values.type == null) && !/^https?:\/\//i.test(values.url)) {
      ctx.error(500, '服务器内部错误。')
    }
    await fillFileAttributes(ctx, values)
  }
  for (const key of model.numbers) {
    if (Object.hasOwn(values, key)) values[key] = values[key] === '' || values[key] == null ? null : Number(values[key])
  }
  for (const key of json) {
    if (Object.hasOwn(values, key)) values[key] = values[key] == null ? null : JSON.stringify(values[key])
  }
  const timed = ['meta', 'phototype'].includes(table)
  let id = previous?.id
  if (!previous) {
    const insert = 'INSERT INTO ' + table + ' SET ?' + (timed ? ',created_at=NOW(),updated_at=NOW()' : '')
    id = (await ctx.db.query(insert, [values])).insertId
    if (table !== 'meta') ctx.status(201)
    if (table === 'phototype' || table === 'space') ctx.header('Location', ctx.host + ctx.path + '/' + id)
  } else if (Object.keys(values).length) {
    await ctx.db.query('UPDATE ' + table + ' SET ?' + (timed ? ',updated_at=NOW()' : '') + ' WHERE id=?', [values, id])
    if (table === 'resource' && subtitlesEnabled(ctx.env) && ['audio', 'video'].includes(previous.type) && !['audio', 'video'].includes(row.type)) {
      await ctx.db.query('DELETE FROM resource_subtitle WHERE media_resource_id=?', [id])
    }
  }
  const saved = await ctx.db.one('SELECT * FROM ' + table + ' WHERE id=?', [id])
  if (table === 'meta') await syncMetaResources(ctx, saved)
  // Yii returns the current ActiveRecord. Until refreshed its attributes keep
  // the caller's JSON key order and TimestampBehavior's SQL expressions.
  const result = !previous && ['space', 'phototype'].includes(table)
    ? { ...values, id } : { ...saved, ...values }
  // In-memory attributes keep numeric strings passed to load(). MySQL
  // casts the actual column value, so subsequent reads return integers.
  for (const key of model.numbers) {
    if (Object.hasOwn(ctx.body, key)) result[key] = ctx.body[key]
  }
  if (table === 'file' && !previous && !Object.hasOwn(ctx.body, 'md5')) delete result.md5
  if (table === 'resource' && !previous) result.created_at = null
  if (timed) {
    result.updated_at = { expression: 'NOW()', params: [] }
    if (!previous) result.created_at = result.updated_at
  }
  return render(ctx, result, ctx.query)
}

async function remove(ctx, model, previous) {
  const { table } = model
  if (table === 'file') {
    const removed = await deleteUnusedLockedFiles(ctx.db, ctx.user.id, [previous.id])
    if (!removed) ctx.error(409, '文件仍在使用，请先解除关联。')
  } else {
    await ctx.db.query('DELETE FROM ' + table + ' WHERE id=?', [previous.id])
  }
  if (table === 'meta') return model.render(ctx, previous, ctx.query)
  if (table === 'resource') await removeUnusedResourceFiles(ctx.db, ctx.user.id, [previous])
  ctx.status(204)
  return null
}

function readsScenes(domain, query) {
  if (domain === 'prefab') return true
  if (domain !== 'space') return false
  // Leave validation of array elements to the renderer, after the ownership check.
  return Array.isArray(query.expand) || format(query).expand('verses')
}

async function readAsset(ctx, model, action) {
  if (action === 'index') return listing(ctx, model)
  const row = await find(ctx, model, false)
  if (model.table === 'resource') await withSubtitleAvailability(ctx, [row])
  return model.render(ctx, row, ctx.query)
}

export const crudRoutes = { 'v1/phototype/by-type': byType }
for (const [domain, model] of Object.entries(models)) {
  for (const action of ['index', 'view', 'create', 'update', 'delete']) {
    crudRoutes['v1/' + domain + '/' + action] = async ctx => {
      if (domain === 'file') {
        const limited = await throttle(ctx, 'rate_limit:ip:user_' + ctx.user.id, 100, 60)
        if (limited) return limited
      }
      if (action === 'index' || action === 'view') {
        if (readsScenes(domain, ctx.query)) {
          return readSnapshot(ctx.db, db => readAsset({ ...ctx, db }, model, action))
        }
        return readAsset(ctx, model, action)
      }
      const files = action === 'delete' ? [] : fileFields(model).map(key => ctx.body[key])
      return fileLinkWrite(ctx, files, async tx => {
        const previous = action === 'create' ? null : await find(tx, model, true)
        return action === 'delete' ? remove(tx, model, previous) : save(tx, model, previous)
      })
    }
  }
}
