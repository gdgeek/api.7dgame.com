import { columnJSON, isRevisionJson } from './canonical.js'
import { placementErrors } from './dependencies.js'
import { validFileLink } from '../assets/file-link-write.js'
import { columnTextError } from '../mysql-text.js'

// Use the writer's session for legacy date formats, rounding and offsets.
// Only created_at uses TIMESTAMP. A scene's updated_at is a DATETIME and
// can legitimately be outside the signed 32-bit Unix timestamp range.
async function validSceneTime(db, key, value) {
  if (!value.isWellFormed() || !value.trim()) return false
  const timestamp = key === 'created_at'
  const { normalized, seconds } = await db.one(timestamp
    ? 'SELECT normalized, UNIX_TIMESTAMP(normalized) AS seconds FROM (SELECT CAST(? AS DATETIME) AS normalized) AS parsed'
    : 'SELECT CAST(? AS DATETIME) AS normalized', [value])
  if (!normalized || /^\d{4}-(?:00-|\d{2}-00)/.test(normalized)) return false
  if (timestamp && !(seconds >= 1 && seconds <= 2147483647)) return false
  if (value === normalized) return true
  // CAST can keep a valid prefix and discard the rest. Read the diagnostics
  // immediately on the same transaction, allowing legacy separator warnings.
  const warnings = await db.query('SHOW WARNINGS')
  return !warnings.some(warning => Number(warning.Code) === 1292)
}

export async function sceneFields(ctx, type, payload, row = {}) {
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
  // Validate the input shape, then store the precision-preserving payload.
  // Number markers used for revisions must not count as JSON containers.
  for (const key of type === 'verse' ? ['info', 'data'] : ['info', 'data', 'events']) {
    if (!Object.hasOwn(body, key)) continue
    if (!isRevisionJson(body[key])) {
      errors[key] = [key[0].toUpperCase() + key.slice(1) + '必须是有效的 JSON。']
    } else {
      fields[key] = payload[key] == null ? null : columnJSON(payload[key])
    }
  }
  if (Object.hasOwn(body, 'data') && !errors.data) {
    const issues = await placementErrors(ctx.db, type, body.data, row.data)
    if (issues.length) errors.data = issues
  }
  for (const [key, label] of [['created_at', 'Created At'], ['updated_at', 'Updated At']]) {
    if (key === 'created_at' ? !row.id : type !== 'verse') continue
    if (typeof body[key] !== 'string') continue
    if (await validSceneTime(ctx.db, key, body[key])) fields[key] = body[key]
    else errors[key] = [label + '是无效的。']
  }
  return { fields, errors }
}
