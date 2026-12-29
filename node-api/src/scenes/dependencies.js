import { initializationProblem } from '../assets/initialization.js'
import { decoded, hash } from './canonical.js'

const children = collection => collection && typeof collection === 'object' ? Object.values(collection) : []

// References only accept safe integer IDs. Parsing without a recursive
// reviver keeps unrelated, deeply nested legacy fields out of this walk.
function referenceData(value) {
  for (let layer = 0; layer < 2 && typeof value === 'string'; layer++) {
    try { value = JSON.parse(value) }
    catch (err) {
      if (err instanceof SyntaxError) break
      throw err
    }
  }
  return value
}

function increment(counts, value, resource) {
  if (typeof value === 'string') {
    if (resource) {
      value = value.trim()
      if (!/^\+?[1-9]\d*$/.test(value)) return
    } else if (!/^\d+$/.test(value)) return
    value = Number(value)
  }
  if (Number.isSafeInteger(value) && value > 0) counts.set(value, (counts.get(value) ?? 0) + 1)
}

// Meta2Resources counts duplicate references, including legacy typed fields
// and top-level ImageTarget addons. A clone introduces another placement.
export function resourceCounts(data) {
  const root = referenceData(data)
  const counts = new Map()
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()
    if (typeof node?.type !== 'string') continue
    const type = node.type.toLowerCase()
    const p = node.parameters ?? {}
    increment(counts, p.resource ?? (['polygen', 'voxel', 'picture', 'video', 'sound'].includes(type) ? p[type] : null), true)
    const entities = children(node.children?.entities)
    for (let i = entities.length - 1; i >= 0; i--) pending.push(entities[i])
  }
  for (const addon of children(root?.children?.addons)) {
    const value = addon?.parameters?.resource
    const empty = !value || value === '0' || (typeof value === 'object' && Object.keys(value).length === 0)
    const image = addon?.type === 'ImageTarget' && empty
    increment(counts, image ? addon.parameters?.picture : value, true)
  }
  return counts
}

export function moduleCounts(data) {
  const counts = new Map()
  const modules = referenceData(data)?.children?.modules
  for (const item of children(modules)) increment(counts, item?.parameters?.meta_id, false)
  return counts
}

export async function placementErrors(db, type, data, previous) {
  const count = type === 'meta' ? resourceCounts : moduleCounts
  const before = count(previous)
  const added = [...count(data)].filter(([id, n]) => n > (before.get(id) ?? 0)).map(([id]) => id)
  if (!added.length) return []
  const refs = new Map()
  if (type === 'meta') refs.set(null, added)
  else {
    const rows = await db.query('SELECT id,data FROM meta WHERE id IN (?)', [added])
    for (const row of rows) refs.set(row.id, [...resourceCounts(row.data).keys()])
  }
  const ids = [...new Set([...refs.values()].flat())]
  if (!ids.length) return []
  const resources = await db.query('SELECT id,type,info FROM resource WHERE id IN (?)', [ids])
  const issues = new Map(resources.map(row => [row.id, initializationProblem(row.type, decoded(row.info))?.message]))
  const errors = []
  for (const [entity, references] of refs) {
    const prefix = entity == null ? '' : 'Entity #' + entity + ', '
    for (const id of references) {
      const issue = issues.has(id) ? issues.get(id) : 'Select an existing resource.'
      if (issue) errors.push(prefix + 'Resource #' + id + ': ' + issue)
    }
  }
  return errors
}

export function confirmResources(ctx, sceneId, metas, resources) {
  const byId = new Map(resources.map(row => [row.id, row]))
  const warnings = []
  const sources = {}
  for (const meta of metas) {
    for (const resourceId of resourceCounts(meta.data).keys()) {
      const row = byId.get(resourceId)
      const label = '素材 #' + resourceId + '（实体 #' + meta.id + '）'
      if (!row) ctx.error(422, label + '不在场景快照中，请重新选择素材')
      if (!row.file?.id || (row.image_id && !row.image?.id)) ctx.error(400, label + '引用的文件不存在')
      const problem = initializationProblem(row.type, row.info)
      if (!problem) continue
      warnings.push({ resourceId, entityId: meta.id, name: row.name ?? '', type: row.type, reason: problem.reason })
      sources[resourceId] = [row.file.id, row.file.md5 ?? null, row.info ?? null]
    }
  }
  if (!warnings.length) return
  warnings.sort((a, b) => a.resourceId - b.resourceId || a.entityId - b.entityId)
  const confirmationKey = hash([sceneId, warnings, sources])
  if (ctx.body?.confirmResourceInfo === confirmationKey) return
  const labels = warnings.map(w => '素材 #' + w.resourceId + '（实体 #' + w.entityId + '）')
  // Throw within the transaction so neither a snapshot nor a receipt is written.
  ctx.error(422, labels.join('、') + ' 缺少有效的初始化信息，可能影响运行效果。是否继续发布？', {
    code: 'resource_info_confirmation_required', confirmationKey, warnings
  })
}
