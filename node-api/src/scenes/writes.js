import { canonical, columnJSON, hash, requestData, revision, timestamp, validUuid } from './canonical.js'
import { assertEditable, codeRow, editable, serialize, syncMetaResources, syncVerseMetas } from './models.js'
import { created } from './bindings.js'
import { positive } from './listing.js'
import { checkStorage, publish } from './publication.js'
import { placementErrors } from './dependencies.js'
import { fileLinkWrite, validFileLink } from '../assets/file-link-write.js'
import { columnTextError, fitsTextBytes } from '../mysql-text.js'

const publicationFields = ['snapshotId', 'publicationVersionId', 'contentHash', 'schemaVersion', 'language']
const copyPublication = source => Object.fromEntries(publicationFields.filter(k => source[k] != null).map(k => [k, source[k]]))
const select = (ctx, type, id, lock = false) => ctx.db.one(`SELECT * FROM ${type} WHERE id=?` + (lock ? ' FOR UPDATE' : ''), [id])
const operationRow = (ctx, op) => ctx.db.one('SELECT * FROM webmcp_operation WHERE actor_id=? AND operation_id=?', [ctx.user.id, op])
const currentRevision = async (ctx, type, row) => revision(row, await codeRow(ctx, type, row.id))

function creationKey(ctx, key) {
  if (!validUuid(key)) ctx.error(400, 'Use a UUID Idempotency-Key')
  return key.toLowerCase()
}

function headers(ctx) {
  const key = ctx.req.headers['idempotency-key']
  const match = ctx.req.headers['if-match']
  if (key == null && match == null) return [null, null]
  if (!validUuid(key) || typeof match !== 'string' || !/^"sha256:[a-f0-9]{64}"$/.test(match)) {
    ctx.error(400, 'Use paired UUID Idempotency-Key and quoted serverRevision If-Match headers')
  }
  return [key.toLowerCase(), match.slice(1, -1)]
}

function record(ctx, operation, fingerprint, receipt) {
  return ctx.db.query('INSERT INTO webmcp_operation SET ?', [{
    actor_id: ctx.user.id, operation_id: operation, request_hash: fingerprint,
    target_type: receipt.targetType, target_id: receipt.targetId, action: receipt.action,
    receipt: canonical(receipt), created_at: timestamp()
  }])
}

function acknowledgment(writeReceipt, replayed) {
  return { id: writeReceipt.targetId, uuid: writeReceipt.uuid, serverRevision: writeReceipt.serverRevision, writeReceipt, replayed }
}

async function replayCreate(ctx, type, op, fingerprint) {
  if (fingerprint && op.request_hash !== fingerprint) ctx.error(409, 'Operation ID already used for a different request')
  if (op.target_type !== type || op.action !== 'create') ctx.error(409, 'Operation key belongs to another action')
  const row = await select(ctx, type, op.target_id)
  if (!row) ctx.error(404, 'Created object is no longer available; it will not be recreated')
  await assertEditable(ctx, type, row)
  return acknowledgment(JSON.parse(op.receipt), true)
}

export async function createOperation(ctx, type) {
  const key = ctx.params.receiptOperationId
  if (key != null) {
    const op = await operationRow(ctx, creationKey(ctx, key))
    if (!op) ctx.error(404, 'Creation not observed; this does not prove failure')
    return replayCreate(ctx, type, op)
  }

  const { operationId, creationUuid } = ctx.query
  if ([operationId, creationUuid].some(v => v != null && typeof v !== 'string')) ctx.error(400, 'Creation identifiers must be UUID strings')
  if (operationId != null) creationKey(ctx, operationId)
  if (creationUuid != null && !validUuid(creationUuid)) ctx.error(400, 'creationUuid must be a UUID')
  if (operationId == null && creationUuid == null) ctx.error(400, 'Provide operationId or creationUuid')
  const uuid = creationUuid?.toLowerCase() ?? null
  const base = {
    contractVersion: 'creation-recovery-v1', targetType: type, operationId: operationId?.toLowerCase() ?? null,
    creationUuid: uuid, verification: 'none', operationVerified: false, retrySafe: false
  }
  const op = base.operationId && await operationRow(ctx, base.operationId)
  if (op) {
    if (op.target_type !== type || op.action !== 'create') return { ...base, status: 'conflict', reason: 'operation_key_conflict' }
    let ack
    try {
      ack = await replayCreate(ctx, type, op)
    } catch (e) {
      if (e.status === 404) return { ...base, status: 'indeterminate', reason: 'created_object_unavailable' }
      if (e.status === 403) return { ...base, status: 'indeterminate', reason: 'permission_denied' }
      throw e
    }
    if (uuid && ack.uuid.toLowerCase() !== uuid) return { ...base, status: 'conflict', reason: 'creation_uuid_mismatch' }
    return { ...base, ...ack, status: 'completed', reason: 'creation_receipt', verification: 'server_acknowledged',
      operationVerified: true, requestHash: op.request_hash, recordedAt: Number(op.created_at) }
  }
  if (uuid) {
    const rows = await ctx.db.query(`SELECT * FROM ${type} WHERE uuid=? AND author_id=?` + (type === 'meta' ? ' AND prefab=0' : '') + ' LIMIT 2', [uuid, ctx.user.id])
    if (rows.length > 1) return { ...base, status: 'conflict', reason: 'ambiguous_uuid' }
    if (rows.length) return { ...base, status: 'observed', reason: 'uuid_match_without_receipt',
      verification: 'uuid_readback', id: rows[0].id, uuid: rows[0].uuid, currentRevision: await currentRevision(ctx, type, rows[0]) }
  }
  return { ...base, status: 'not_observed', reason: 'no_accessible_creation_evidence' }
}

export async function operation(ctx, type) {
  const { operationId, id } = ctx.params
  if (!validUuid(operationId)) ctx.error(400, 'Invalid operation ID')
  const row = await select(ctx, type, id)
  if (!row) ctx.error(404, 'Write target not found')
  await assertEditable(ctx, type, row)
  const op = await operationRow(ctx, operationId.toLowerCase())
  if (!op || op.target_type !== type || Number(op.target_id) !== Number(id)) ctx.error(404, 'Operation not observed; this does not prove it failed')
  return JSON.parse(op.receipt)
}

async function attributes(ctx, type, payload, row = {}) {
  const { body } = ctx
  const fields = { updater_id: ctx.user.id }
  const errors = {}
  if (!row.id) fields.author_id = ctx.user.id
  if (type === 'meta') fields.prefab = 0
  const strings = type === 'meta' ? ['uuid', 'title'] : ['name', 'uuid', 'description']
  const name = 'name' in body ? body.name : row.name
  if (type === 'verse' && (name == null || (typeof name === 'string' && !name.trim()))) errors.name = ['名字不能为空。']
  // Yii validates supplied foreign keys before BlameableBehavior records the
  // actor. Only the original verse create path loads author_id from the user.
  const references = { author_id:'Author ID', updater_id:'Updater ID', image_id:'Image ID' }
  const ids = {}
  for (const [key,label] of Object.entries(references)) {
    if (key === 'author_id' && (row.id || type !== 'verse' || ctx.req.headers['idempotency-key'] != null)) continue
    const value = body[key]
    if (value == null || value === '') continue
    if (!['string','number'].includes(typeof value) || !/^\s*[+-]?\d+\s*$/.test(value)) errors[key] = [label + '必须是整数。']
    else ids[key] = Number(value)
  }
  for (const key of strings) {
    if (!Object.hasOwn(body, key)) continue
    const value = body[key]
    const label = key === 'name' ? '名字' : key[0].toUpperCase() + key.slice(1)
    const issue = value == null ? null : await columnTextError(ctx.db, type, key, value)
    if (issue) errors[key] = [label + issue]
    else fields[key] = value
  }
  if (fields.uuid && fields.uuid !== row.uuid && await ctx.db.one(`SELECT id FROM ${type} WHERE uuid=? AND id<>?`, [fields.uuid, row.id ?? 0])) {
    errors.uuid = ['Uuid的值"' + fields.uuid + '"已经被占用了。']
  }
  for (const key of ['author_id','image_id','updater_id']) {
    if (ids[key] == null) continue
    const valid = key === 'image_id' ? await validFileLink(ctx, ids[key]) :
      await ctx.db.one('SELECT id FROM user WHERE id=?', [ids[key]])
    if (!valid) errors[key] = [references[key] + '是无效的。']
  }
  if ('image_id' in body) fields.image_id = ids.image_id ?? null
  if ('data' in body) {
    const issues = await placementErrors(ctx.db, type, body.data, row.data)
    if (issues.length) errors.data = issues
  }
  for (const key of type === 'verse' ? ['info', 'data'] : ['info', 'data', 'events']) {
    if (key in body) fields[key] = payload[key] == null ? null : columnJSON(payload[key])
  }
  if (row.id && typeof body.created_at === 'string') fields.created_at = body.created_at
  if (type === 'verse' && typeof body.updated_at === 'string') fields.updated_at = body.updated_at
  return { fields, errors }
}

export async function create(ctx, type) {
  const key = ctx.req.headers['idempotency-key']
  const body = requestData(ctx)
  let op, fingerprint
  if (key != null) {
    op = creationKey(ctx, key)
    if ('if-match' in ctx.req.headers) ctx.error(400, 'New objects do not accept If-Match')
    if (!validUuid(ctx.body.uuid)) ctx.error(400, 'New objects require a stable UUID')
    if (Buffer.byteLength(canonical(body)) > 2097152) ctx.error(400, 'Creation data too large')
    fingerprint = hash([type, 'create', body])
    const previous = await operationRow(ctx, op)
    if (previous) return replayCreate(ctx, type, previous, fingerprint)
  }
  try {
    return await fileLinkWrite(ctx, [ctx.body.image_id], async tx => {
      const { db } = tx
      // Reserve the actor's key first. Other transactions cannot observe it until commit.
      if (op) await record(tx, op, fingerprint, { targetType: type, targetId: 0, action: 'create' })
      const { fields, errors } = await attributes(tx, type, body)
      if (Object.keys(errors).length) {
        if (errors.data && (op || type === 'meta')) ctx.error(422, errors.data[0])
        if (op) ctx.error(400, 'Invalid creation data; nothing was saved')
        if (type === 'meta') return errors
        ctx.status(422)
        return Object.entries(errors).map(([field, messages]) => ({ field, message: messages[0] }))
      }
      const { insertId } = await db.query(`INSERT INTO ${type} SET ?,created_at=NOW()` + (type === 'meta' ? ',updated_at=NOW()' : ''), [fields])
      const row = await select(tx, type, insertId)
      if (type === 'meta') await syncMetaResources(tx, row)
      else await syncVerseMetas(tx, row)
      if (op) {
        await assertEditable(tx, type, row)
        const receipt = { operationId: op, status: 'completed', targetType: type, targetId: row.id,
          action: 'create', serverRevision: await currentRevision(tx, type, row), uuid: row.uuid }
        await db.query('UPDATE webmcp_operation SET target_id=?,receipt=? WHERE actor_id=? AND operation_id=?',
          [insertId, canonical(receipt), ctx.user.id, op])
        return acknowledgment(receipt, false)
      }
      if (type === 'verse') created(ctx, 'verses', row.id)
      // The legacy create actions serialize ActiveRecord before refresh. Its
      // timestamp attributes still contain the expressions used by INSERT.
      const now = { expression: 'NOW()', params: [] }
      const result = await serialize(tx, type, {
        ...row, image_id: ctx.body.image_id ?? null,
        created_at: now, updated_at: type === 'meta' ? now : (fields.updated_at ?? null)
      })
      if (type === 'verse' && !Object.hasOwn(fields, 'uuid')) delete result.uuid
      return result
    })
  } catch (e) {
    if (op && e.errno === 1062) {
      const previous = await operationRow(ctx, op)
      if (previous) return replayCreate(ctx, type, previous, fingerprint)
    }
    throw e
  }
}

export async function remove(ctx, type) {
  return ctx.db.transaction(async db => {
    const tx = { ...ctx, db }
    const row = await select(tx, type, ctx.params.id, true)
    if (!row) ctx.error(404, type === 'meta' ? 'Meta not found' : 'Object not found: ' + ctx.params.id)
    await assertEditable(tx, type, row)
    if (row.prefab === 1) ctx.error(403, 'You can not delete this item')
    await db.query(`DELETE FROM ${type} WHERE id=?`, [row.id])
    if (type === 'meta') return serialize(tx, type, row)
    ctx.status(204)
    return null
  })
}

async function saveCode(ctx, type, id) {
  const { blockly = null, js = null, lua = null } = ctx.body
  const table = type + '_code'
  for (const [field, value] of Object.entries({ blockly, js, lua })) {
    if (value != null && !await fitsTextBytes(ctx.db, table, field, value)) {
      ctx.error(400, 'Invalid script; nothing was saved')
    }
  }
  // The parent row is locked by write(). Updating an existing script via
  // INSERT ... ON DUPLICATE would consume an ID even on an identical save.
  const fk = type + '_id'
  const previous = await ctx.db.one('SELECT id FROM ' + table + ' WHERE ' + fk + '=? FOR UPDATE',[id])
  if (previous) await ctx.db.query('UPDATE ' + table + ' SET blockly=?,js=?,lua=? WHERE id=?',[blockly,js,lua,previous.id])
  else await ctx.db.query('INSERT INTO ' + table + ' (' + fk + ',blockly,js,lua) VALUES (?,?,?,?)',[id,blockly,js,lua])
  return { blockly, js, lua }
}

async function save(ctx, type, row, payload) {
  const { fields, errors } = await attributes(ctx, type, payload, row)
  if (errors.data) ctx.error(422, errors.data[0])
  if (Object.keys(errors).length) ctx.error(400, 'Invalid editor data; nothing was saved')
  await ctx.db.query(`UPDATE ${type} SET ?` + (type === 'meta' ? ',updated_at=NOW()' : '') + ' WHERE id=?', [fields, row.id])
  const updated = await select(ctx, type, row.id)
  if (type === 'meta') await syncMetaResources(ctx, updated)
  else if (row.data !== updated.data) await syncVerseMetas(ctx, updated)
  return serialize(ctx, type, updated, {})
}

function metadataOnly(ctx) {
  const keys = Object.keys(ctx.body).filter(k => k !== 'version')
  if (keys.some(k => !['name', 'description', 'image_id'].includes(k))) {
    ctx.error(400, 'Root may only update the scene name, description or cover without scene edit permission')
  }
  if (!keys.length) ctx.error(400, 'At least one scene information field is required')
}

export async function write(ctx, type, action) {
  const id = positive(ctx, ctx.params.id ?? ctx.query.id, 'id')
  let body = requestData(ctx)
  if (action === 'publish') {
    const language = ctx.query.cl ?? 'lua'
    if (!['lua', 'js'].includes(language)) ctx.error(400, 'Unsupported publication language')
    if (body.confirmResourceInfo != null && typeof body.confirmResourceInfo !== 'string') {
      ctx.error(400, 'confirmResourceInfo must be a confirmation key')
    }
    body = { ...body, _publicationLanguage: language }
  }
  const [operationId, expected] = headers(ctx)
  if (action === 'publish') await checkStorage(ctx)
  const fingerprint = operationId && hash([type, id, action, expected, body])
  const allowMetadata = type === 'verse' && action === 'save' && await ctx.can('root')
  try {
    const files = action === 'publish' || action === 'save_code' ? [] : [ctx.body.image_id]
    return await fileLinkWrite(ctx, files, async tx => {
      // The owner lock precedes all consistent reads; the complete capture and its receipt share this transaction.
      const row = await select(tx, type, id, true)
      if (!row) ctx.error(404, 'Write target not found')
      if (allowMetadata && !await editable(tx, type, row)) metadataOnly(ctx)
      else await assertEditable(tx, type, row)

      if (operationId) {
        const previous = await operationRow(tx, operationId)
        if (previous) {
          if (previous.request_hash !== fingerprint) ctx.error(409, 'Operation ID was already used for a different request')
          const receipt = JSON.parse(previous.receipt)
          return { id: receipt.snapshotId ?? receipt.targetId, serverRevision: receipt.serverRevision,
            writeReceipt: receipt, replayed: true, ...copyPublication(receipt) }
        }
        if (expected !== await currentRevision(tx, type, row)) ctx.error(409, 'Content changed on the server. Reload and review before saving or publishing.')
      }

      let result
      if (action === 'save_code') result = await saveCode(tx, type, id)
      else if (action === 'publish') result = await publish(tx, row, operationId)
      else result = await save(tx, type, row, body)
      result.serverRevision = await currentRevision(tx, type, await select(tx, type, id))
      if (operationId) {
        result.writeReceipt = { operationId, status: 'completed', targetType: type, targetId: id, action,
          serverRevision: result.serverRevision, ...copyPublication(result) }
        await record(tx, operationId, fingerprint, result.writeReceipt)
      }
      return result
    }, { isolation: 'REPEATABLE READ' })
  } catch (e) {
    if (operationId && e.errno === 1062 && await operationRow(ctx, operationId)) {
      ctx.error(409, 'Operation ID was already used; query its receipt before retrying')
    }
    throw e
  }
}
