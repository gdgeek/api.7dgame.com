import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { crc32, inflateRaw } from 'node:zlib'
import { promisify } from 'node:util'
import AdmZip from 'adm-zip'
import { deflateRaw } from 'pako'
import { codeRow, codesById } from '../scenes/codes.js'
import { filesById } from './page-relations.js'
import { syncMetaResources, syncVerseMetas, verseResources, viewable } from '../scenes/models.js'
import { decoded } from '../scenes/canonical.js'
import { parseIntegerJson, stringifyIntegerJson } from '../json-integers.js'
import { file, pick } from './models.js'
import { initialize } from './initialization.js'
import { placementErrors } from '../scenes/dependencies.js'
import { fillFileAttributes } from './crud.js'
import { requireManagement } from './access.js'
import { assertFields } from './validation.js'
import { downloadRange } from './storage.js'

const version = 1
const maxSceneSize = 64 * 1024 * 1024
const inflate = promisify(inflateRaw)
const json = value => value == null ? null : stringifyIntegerJson(value)
const mapResult = map => map.size ? Object.fromEntries(map) : []

function code(row) {
  return row ? pick(row, ['blockly', 'lua', 'js']) : null
}

function resourcesByMeta(metas, resources, links) {
  const byId = new Map(resources.map(r => [r.id, r]))
  const grouped = new Map(metas.map(m => [m.id, []]))
  for (const { meta_id, resource_id } of links) {
    const resource = byId.get(resource_id)
    if (resource) grouped.get(meta_id)?.push(resource)
  }
  return grouped
}

function packageFiles(db, scene, metas, resources) {
  const fileIds = new Set()
  if (scene.image_id) fileIds.add(scene.image_id)
  for (const meta of metas) if (meta.image_id) fileIds.add(meta.image_id)
  for (const asset of resources) {
    if (asset.file_id) fileIds.add(asset.file_id)
    if (asset.image_id) fileIds.add(asset.image_id)
  }
  return filesById(db, fileIds)
}

export async function exportScene(ctx) {
  const { db, params: { id } } = ctx
  const row = await db.one('SELECT * FROM verse WHERE id=?', [id])
  if (!row) ctx.error(404, 'Verse not found')
  if (!await viewable(ctx, row)) ctx.error(403, 'You are not authorized to access this verse')
  const list = await db.query('SELECT * FROM meta WHERE id IN (SELECT meta_id FROM verse_meta WHERE verse_id=?)', [id])
  const metaIds = list.map(m => m.id)
  const metaResourceLinks = metaIds.length ? await db.query(
    'SELECT meta_id,resource_id FROM meta_resource WHERE meta_id IN (?)', [metaIds]) : []
  const assets = await db.query(verseResources, [id])
  const files = await packageFiles(db, row, list, assets)
  const projectFile = id => file(ctx, files.get(id))
  const verse = {
    ...pick(row, ['id', 'author_id', 'name', 'description']),
    info: decoded(row.info), data: decoded(row.data), uuid: row.uuid, version, verseRelease: null,
    image: projectFile(row.image_id), verseCode: code(await codeRow(ctx, 'verse', row.id))
  }
  const resources = assets.map(resource => ({
    ...pick(resource, ['id', 'uuid', 'name', 'type']),
    info: decoded(resource.info), created_at: resource.created_at,
    file: projectFile(resource.file_id), image: projectFile(resource.image_id)
  }))
  const grouped = resourcesByMeta(list, resources, metaResourceLinks)
  const scripts = await codesById(db, 'meta', metaIds)
  const metas = list.map(meta => ({
    ...pick(meta, ['id', 'author_id', 'uuid', 'title']),
    data: decoded(meta.data), events: decoded(meta.events), image_id: meta.image_id,
    image: projectFile(meta.image_id), prefab: meta.prefab, resources: grouped.get(meta.id),
    editable: +meta.author_id === +ctx.user.id, viewable: Boolean(ctx.user), metaCode: code(scripts.get(meta.id))
  }))
  return { verse, metas, resources, metaResourceLinks }
}

function sceneArchive(data) {
  // Match PHP ZipArchive's UNIX header and maximum-compression zlib stream.
  // Node's built-in zlib uses a different encoder, changing HTTP range offsets.
  const zip = new AdmZip({ decoder: { encode: value => Buffer.from(value), decode: value => value.toString(), efs: false } })
  const json = JSON.stringify(data, null, 4).replaceAll('/', '\\/').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
  const source = Buffer.from(json)
  const entry = zip.addFile('scene.json', source, '', 0o666)
  const compressed = deflateRaw(source, { level: 9 })
  entry.header.made = 0x033f
  entry.header.flags = 2
  entry.header.compressedSize = compressed.length
  const local = entry.packLocalHeader()
  const central = entry.packCentralHeader()
  // One entry, one disk, no comment. Keep the compressed stream verbatim.
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(local.length + compressed.length, 16)
  return Buffer.concat([local, compressed, central, end])
}

async function exportZip(ctx) {
  const data = await exportScene(ctx)
  const body = sceneArchive(data)
  const range = downloadRange(ctx, body.length)
  if (!range) ctx.error(416, '')
  ctx.header('Content-Type', 'application/zip')
  ctx.header('Content-Disposition', 'attachment; filename="scene_' + data.verse.id + '.zip"')
  return body.subarray(range.start, range.end + 1)
}

// Never extract names supplied in the archive. Bound actual inflater output,
// including archives whose declared size is smaller than their real payload.
export async function parseZip(ctx) {
  const upload = ctx.files.file
  if (!upload?.path) ctx.error(400, 'Invalid ZIP file')
  let entry
  try { entry = new AdmZip(await readFile(upload.path)).getEntry('scene.json') }
  catch { ctx.error(400, 'Invalid ZIP file') }
  if (!entry) ctx.error(400, 'ZIP file does not contain scene.json')
  const { size, method, encrypted, crc } = entry.header
  if (encrypted || ![0, 8].includes(method) || size > maxSceneSize) ctx.error(400, 'Invalid ZIP file')
  let payload
  try {
    const data = entry.getCompressedData()
    payload = method === 0 ? data : await inflate(data, { maxOutputLength: maxSceneSize })
  } catch { ctx.error(400, 'Invalid ZIP file') }
  if (payload.length !== size || crc32(payload) !== crc) ctx.error(400, 'Invalid ZIP file')
  try {
    const output = parseIntegerJson(new TextDecoder('utf-8', { fatal: true }).decode(payload))
    if (output != null) return output
  } catch { /* report the same message for malformed UTF-8 or JSON */ }
  ctx.error(400, 'Invalid JSON in scene.json')
}

function validate(ctx, data) {
  const fail = field => ctx.error(400, 'Missing required field: ' + field)
  function requireFields(row, prefix, keys) {
    for (const key of keys) {
      if (row?.[key] == null || row[key] === '') fail(prefix + '.' + key)
    }
    if (row.image != null) {
      const missing = ['url', 'filename', 'key'].filter(key => row.image[key] == null || row.image[key] === '')
      if (missing.length) fail(missing.map(key => prefix + '.image.' + key).join(', '))
      assertFields(ctx, prefix + '.image', row.image)
    }
  }
  if (!data?.verse || typeof data.verse !== 'object') fail('verse')
  const verse = data.verse
  requireFields(verse, 'verse', ['name', 'uuid'])
  for (const name of ['data', 'version']) if (!Object.hasOwn(verse, name)) fail('verse.' + name)
  for (const field of ['metas', 'resources', 'resourceFileMappings', 'metaResourceLinks']) {
    if (Object.hasOwn(data, field) && !Array.isArray(data[field])) ctx.error(400, 'Invalid ' + field)
  }
  data.metas?.forEach((meta, index) => requireFields(meta, 'metas[' + index + ']', ['title', 'uuid']))
  data.resourceFileMappings?.forEach((r, index) =>
    requireFields(r, 'resourceFileMappings[' + index + ']', ['originalUuid', 'fileId', 'name', 'type']))
  const supplied = parseInt(verse.version, 10) || 0
  if (supplied !== version) ctx.error(400, 'Version mismatch: package version is ' + supplied + ', but current system version is ' + version)

  // Check both exported archives with embedded files and pre-uploaded mappings.
  // These checks also run before starting a batch distribution to campus users.
  if (typeof verse.name !== 'string' || !verse.name.trim()) ctx.error(400, 'Invalid verse.name')
  assertFields(ctx, 'verse', verse, { text: ['description'] })
  validateCode(ctx, 'verse', verse.verseCode)
  data.metas?.forEach((meta, index) => {
    const path = 'metas[' + index + ']'
    if (typeof meta.title !== 'string' || !meta.title.trim()) ctx.error(400, 'Invalid ' + path + '.title')
    assertFields(ctx, path, meta, { numbers: ['prefab'] })
    validateCode(ctx, 'meta', meta.metaCode)
  })
  const source = data.resourceFileMappings?.length ? 'resourceFileMappings' : 'resources'
  data[source]?.forEach((row, index) => {
    const path = source + '[' + index + ']'
    if (source === 'resources') {
      requireFields(row, path, ['name', 'type', 'file'])
      assertFields(ctx, path + '.file', row.file)
    }
    if (typeof row.name !== 'string' || !importName(row.name).trim()) ctx.error(400, 'Invalid ' + path + '.name')
    assertFields(ctx, path, row, { required: ['type'], text: ['type'] })
  })
}

function batchTimestamp() {
  // PHP application timezone is Asia/Shanghai, independent of the DB/session timezone.
  return '_' + new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-')
}

export function importName(value, timestamp = '') {
  let name = timestamp ? String(value).trim() : String(value)
  for (;;) {
    const previous = name
    if (timestamp) name = name.replace(/ - (副本|Copy|コピー|สำเนา)$/, '').trim()
    const suffix = /（副本 (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)）$/.exec(name) ||
      (timestamp && /_(\d{4}-\d\d-\d\d)_(\d\d-\d\d-\d\d)$/.exec(name))
    if (suffix) {
      const date = suffix[1] + 'T' + suffix[2].replaceAll('-', ':') + '.000Z'
      const parsed = new Date(date)
      if (Number.isFinite(parsed.getTime()) && parsed.toISOString() === date && !date.startsWith('0000')) {
        name = name.slice(0, suffix.index)
        if (timestamp) name = name.trim()
      }
    }
    if (name === previous) break
  }
  if (timestamp && !name) throw new Error('Scene or entity name must contain a non-empty base name.')
  return [...name].slice(0, 255 - timestamp.length).join('') + timestamp
}

// IdRemapper treats numeric strings and UUIDs as eligible only for meta_id.
// A string-valued resource may be a URL or an external key and is left intact.
export function remap(input, resources, metas) {
  let parsed = input
  if (typeof input === 'string') {
    try { parsed = parseIntegerJson(input) } catch { return input }
  }
  if (!parsed || typeof parsed !== 'object') return input
  const result = structuredClone(parsed)
  const queue = [result]
  while (queue.length) {
    const current = queue.pop()
    for (const [key, value] of Object.entries(current)) {
      const numeric = typeof value === 'bigint' || Number.isInteger(value)
      if (value && typeof value === 'object') queue.push(value)
      else if (key === 'resource' && numeric) current[key] = resources.get(String(value)) ?? value
      else if (key === 'meta_id' && metas && (numeric || typeof value === 'string')) {
        current[key] = metas.get(String(value)) ?? value
      }
    }
  }
  return result
}

function validateCode(ctx, type, code) {
  if (code == null) return
  if (typeof code !== 'object' || (Array.isArray(code) && code.length)) ctx.error(400, 'Invalid ' + type + 'Code')
  for (const field of ['lua', 'js', 'blockly']) {
    if (code[field] != null && typeof code[field] !== 'string') ctx.error(400, 'Invalid ' + type + 'Code')
  }
  // verse_code.blockly is TEXT, meta_code.blockly is MEDIUMTEXT.
  if (Buffer.byteLength(code.blockly ?? '') > (type === 'verse' ? 65535 : 16777215)) {
    ctx.error(400, 'Invalid ' + type + 'Code.blockly')
  }
}

async function addCode(ctx, type, id, code) {
  if (!code || !Object.keys(code).length) return
  const fields = pick(code, ['lua', 'js', 'blockly'])
  await ctx.db.query('INSERT INTO ' + type + '_code SET ?', [{ ...fields, [type + '_id']: id }])
}

async function insertScene(ctx, data) {
  const { db, user } = ctx
  const { verse, metas = [], resources = [], resourceFileMappings = [] } = data
  const timestamp = batchTimestamp()
  const ownership = { author_id: user.id, updater_id: user.id }
  const files = new Map()
  const resourceUuids = new Map()
  const resourceNumbers = new Map()
  const metaUuids = new Map()
  const metaNumbers = new Map()

  async function createFile(input) {
    if (!input) return null
    const fields = pick(input, ['url', 'filename', 'key', 'md5', 'type', 'size'])
    if (fields.size === '') fields.size = null
    const values = await fillFileAttributes(ctx, fields)
    assertFields(ctx, 'file', values)
    const { insertId } = await db.query('INSERT INTO file SET ?', [{ ...values, user_id: user.id }])
    if (input.id != null) files.set(String(input.id), insertId)
    return insertId
  }

  const mappings = [...resourceFileMappings]
  if (!mappings.length) {
    for (const item of resources) {
      mappings.push({ ...item, originalUuid: item.uuid, originalId: item.id, fileId: await createFile(item.file) })
    }
  }

  for (const mapping of mappings) {
    if (String(mapping.type).trim().toLowerCase() === 'subtitle') await requireManagement(ctx)
    const source = { type: mapping.type, info: mapping.info }
    const name = importName(mapping.name)
    const issue = initialize(source)
    if (issue) ctx.error(422, 'Resource ' + name + ': ' + issue)
    const { insertId } = await db.query('INSERT INTO resource SET ?', [{
      ...ownership, uuid: randomUUID(), name, type: mapping.type,
      info: json(source.info), file_id: mapping.fileId, image_id: await createFile(mapping.image)
    }])
    resourceUuids.set(String(mapping.originalUuid), insertId)
    if (mapping.originalId != null) resourceNumbers.set(String(mapping.originalId), insertId)
  }

  const { insertId: verseId } = await db.query('INSERT INTO verse SET ?', [{
    ...ownership, uuid: randomUUID(), name: importName(verse.name, timestamp),
    description: verse.description ?? null, image_id: await createFile(verse.image)
  }])
  await addCode(ctx, 'verse', verseId, verse.verseCode)
  const resourceIds = new Map([...resourceNumbers, ...resourceUuids])
  for (const meta of metas) {
    const fields = {
      ...ownership, uuid: randomUUID(), title: importName(meta.title, timestamp), prefab: Number(meta.prefab ?? 0),
      image_id: await createFile(meta.image),
      data: json(remap(meta.data, resourceIds)), events: json(remap(meta.events, resourceIds))
    }
    const issues = await placementErrors(db, 'meta', fields.data)
    if (issues.length) ctx.error(422, issues[0])
    const { insertId } = await db.query('INSERT INTO meta SET ?', [fields])
    metaUuids.set(String(meta.uuid), insertId)
    if (meta.id != null) metaNumbers.set(String(meta.id), insertId)
    await addCode(ctx, 'meta', insertId, meta.metaCode)
    // Yii Meta::afterSave rebuilds the links from the final remapped JSON.
    await syncMetaResources(ctx, { id: insertId, data: fields.data })
  }
  const sceneData = json(remap(verse.data, resourceIds, new Map([...metaNumbers, ...metaUuids])))
  const issues = await placementErrors(db, 'verse', sceneData)
  if (issues.length) ctx.error(422, issues[0])
  await db.query('UPDATE verse SET data=? WHERE id=?', [sceneData, verseId])
  if (sceneData != null) {
    await syncVerseMetas(ctx, { id: verseId, data: sceneData })
  } else {
    // Saving a null scene twice does not trigger Verse::refreshMetas.
    for (const metaId of metaUuids.values()) {
      await db.query('INSERT INTO verse_meta (verse_id,meta_id) VALUES (?,?)', [verseId, metaId])
    }
  }
  return { verseId, metaIdMap: mapResult(metaUuids), resourceIdMap: mapResult(resourceUuids), fileIdMap: mapResult(files) }
}

async function validateFileIds(ctx, data, actor) {
  for (const { fileId } of data.resourceFileMappings ?? []) {
    if (!/^[1-9]\d*$/.test(String(fileId)) || !['string', 'number'].includes(typeof fileId)) ctx.error(422, 'Invalid fileId')
    const record = await ctx.db.one('SELECT user_id FROM file WHERE id=? FOR SHARE', [fileId])
    if (!record) ctx.error(422, 'File not found for fileId: ' + fileId)
    if (+record.user_id !== +actor) ctx.error(403, 'You are not authorized to use fileId: ' + fileId)
  }
}

export async function validatePackage(ctx, data) {
  validate(ctx, data)
  return validateFileIds(ctx, data, ctx.user.id)
}

export async function importScene(ctx, data, actor = ctx.user.id) {
  validate(ctx, data)
  return ctx.db.transaction(async db => {
    const tx = { ...ctx, db }
    await validateFileIds(tx, data, actor)
    return insertScene(tx, data)
  })
}

export const packageRoutes = {
  'v1/scene-package/export': exportScene,
  'v1/scene-package/export-zip': exportZip,
  'v1/scene-package/import': ctx => importScene(ctx, ctx.body),
  'v1/scene-package/import-zip': async ctx => importScene(ctx, await parseZip(ctx))
}
