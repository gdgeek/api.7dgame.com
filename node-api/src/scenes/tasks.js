import { canonical, timestamp, validUuid } from './canonical.js'
import { parseIntegerJson } from '../json-integers.js'
import { isEncodableJson } from '../mysql-json.js'
import { textError } from '../mysql-text.js'

// Evidence is caller-reported. Persist plans and checkpoints only. No tools execute here.
const tools = new Set([
  'stage_authoring_creation', 'complete_authoring_draft', 'open_authoring_object', 'stage_object_cover',
  'get_object_cover', 'search_authoring_assets', 'get_asset_metadata', 'open_entity_script_editor',
  'close_entity_script_editor', 'open_scene_script_editor', 'close_scene_script_editor',
  'stage_resource_placement', 'complete_resource_placement', 'stage_scene_entity_placement',
  'complete_scene_entity_placement', 'stage_script_block_batch', 'complete_script_block_batch',
  'stage_meta_script_replace', 'complete_meta_script_replace', 'stage_scene_script_replace',
  'complete_scene_script_replace', 'get_entity_tree', 'get_scene_modules', 'get_script_block_catalog',
  'validate_meta_script', 'validate_scene_script'
].map(tool => 'xrugc_' + tool))

const allowed = (obj, keys) => obj && typeof obj === 'object' && Object.keys(obj).every(key => keys.includes(key))
const validStatus = status => typeof status === 'string' && Buffer.byteLength(status) <= 40
const leaseSeconds = 120
function uuid(ctx, value) {
  if (!validUuid(value)) ctx.error(400, 'Invalid task or claim ID')
  return value.toLowerCase()
}

function encode(ctx, value, max) {
  if (!isEncodableJson(value, { depth: 62, integers: true })) ctx.error(400, 'Invalid task JSON')
  let data
  try { data = canonical(value, 61) } catch (e) {
    if (e instanceof RangeError) ctx.error(400, 'Invalid task JSON')
    throw e
  }
  if (Buffer.byteLength(data) > max) ctx.error(400, 'Task evidence too large')
  return data
}

async function get(ctx, id, lock = false) {
  const row = await ctx.db.one('SELECT * FROM webmcp_authoring_task WHERE task_id=? AND actor_id=?' + (lock ? ' FOR UPDATE' : ''), [id, ctx.user.id])
  if (!row) ctx.error(404, 'Task not found')
  return row
}

function publicRow(row) {
  return { taskId: row.task_id, name: row.name, revision: row.revision,
    plan: parseIntegerJson(row.plan, { raw: true }), progress: parseIntegerJson(row.progress, { raw: true }),
    leaseUntil: row.lease_until, updatedAt: row.updated_at, persistence: 'server', resultEvidence: 'client_reported; verify writes using server operation receipts' }
}

async function create(ctx) {
  const { taskId, name, steps } = ctx.body
  const id = uuid(ctx, taskId)
  if (textError(name, 120) || !name.trim() || !Array.isArray(steps) || !steps.length || steps.length > 30) {
    ctx.error(400, 'Invalid task plan')
  }
  const keys = new Set()
  for (const step of steps) {
    if (!allowed(step, ['key', 'tool', 'input', 'target']) || typeof step.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(step.key) ||
      keys.has(step.key) || !tools.has(step.tool) || !step.input || typeof step.input !== 'object') ctx.error(400, 'Invalid task step')
    if (['constructor', 'prototype', '__proto__'].includes(step.key)) ctx.error(400, 'Invalid task key')
    keys.add(step.key)
  }
  const plan = encode(ctx, steps, 262144)
  const acknowledge = row => {
    if (row.name !== name || row.plan !== plan) ctx.error(409, 'Task ID already has another plan')
    return publicRow(row)
  }
  return ctx.db.transaction(async db => {
    const actor = ctx.user.id
    await db.one('SELECT id FROM user WHERE id=? FOR UPDATE', [actor])
    const existing = await db.one('SELECT * FROM webmcp_authoring_task WHERE task_id=? AND actor_id=?', [id, actor])
    if (existing) return acknowledge(existing)
    const count = await db.one('SELECT COUNT(*) AS n FROM webmcp_authoring_task WHERE actor_id=?', [actor])
    if (Number(count.n) >= 200) ctx.error(409, 'Task quota reached; retain/export existing evidence before creating more tasks')
    const progress = { index: 0, status: 'preview', states: steps.map(({ key }) => ({ key, status: 'planned' })) }
    const now = timestamp()
    try {
      await db.query('INSERT INTO webmcp_authoring_task SET ?', [{ task_id: id, actor_id: actor, name, plan, progress: canonical(progress),
        revision: 1, lease_id: null, lease_until: 0, created_at: now, updated_at: now }])
    } catch (e) {
      if (e.errno !== 1062) throw e
    }
    return acknowledge(await get({ ...ctx, db }, id))
  })
}

async function listing(ctx) {
  const offset = Number.parseInt(ctx.query.offset, 10) || 0
  if (offset < 0 || offset > 100000) ctx.error(400, 'Invalid task offset')
  const rows = await ctx.db.query(`SELECT task_id,name,revision,updated_at,progress FROM webmcp_authoring_task
    WHERE actor_id=? ORDER BY updated_at DESC,task_id LIMIT 21 OFFSET ?`, [ctx.user.id, offset])
  const items = rows.slice(0, 20).map(row => {
    const { status, index } = JSON.parse(row.progress)
    return { taskId: row.task_id, name: row.name, revision: row.revision, status, index, updatedAt: row.updated_at }
  })
  return { items, nextOffset: rows.length > 20 ? offset + 20 : null }
}

function validateProgress(ctx, progress, steps) {
  if (!allowed(progress, ['index', 'status', 'states']) || !Number.isInteger(progress.index) ||
      progress.index < 0 || progress.index > steps.length || !validStatus(progress.status) ||
      !Array.isArray(progress.states) || progress.states.length !== steps.length) ctx.error(400, 'Invalid task progress')
  for (const [i, state] of progress.states.entries()) {
    if (!allowed(state, ['key', 'status', 'result', 'operationId', 'target']) || state.key !== steps[i].key ||
        !validStatus(state.status)) ctx.error(400, 'Invalid step evidence')
  }
  return encode(ctx, progress, 1048576)
}

async function change(ctx, action) {
  const claim = uuid(ctx, ctx.body.claimId)
  const version = ctx.body.revision
  if (!Number.isSafeInteger(version) || version < 1) ctx.error(400, 'Task revision required')
  const id = uuid(ctx, ctx.params.id)
  return ctx.db.transaction(async db => {
    const row = await get({ ...ctx, db }, id, true)
    if (row.revision !== version) ctx.error(409, 'Task progress changed; reload before continuing')
    const now = timestamp()
    const changes = { revision: version + 1, updated_at: now, lease_until: now + leaseSeconds }
    if (action === 'claim') {
      if (row.lease_until > now && row.lease_id !== claim) ctx.error(409, 'Another client is advancing this task')
      changes.lease_id = claim
    } else {
      if (row.lease_id !== claim || row.lease_until <= now) ctx.error(409, 'Task lease expired; read progress and original receipt')
      changes.progress = validateProgress(ctx, ctx.body.progress, JSON.parse(row.plan))
      if (ctx.body.release === true) Object.assign(changes, { lease_id: null, lease_until: 0 })
    }
    await db.query('UPDATE webmcp_authoring_task SET ? WHERE task_id=? AND actor_id=?', [changes, id, ctx.user.id])
    return publicRow({ ...row, ...changes })
  })
}

export async function task(ctx, action) {
  if (ctx.req.method === 'HEAD') ctx.error(405, 'Method Not Allowed. This URL can only handle the following request methods: GET.')
  if (action === 'index') return listing(ctx)
  if (action === 'view') return publicRow(await get(ctx, uuid(ctx, ctx.params.id)))
  if (ctx.rawBody?.length && !ctx.req.headers['content-type']?.includes('application/json')) ctx.error(400, 'Invalid task JSON')
  if (action === 'create') return create(ctx)
  return change(ctx, action)
}
