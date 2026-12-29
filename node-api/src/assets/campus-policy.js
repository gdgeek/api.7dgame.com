// The public API accepts digit strings with leading zeroes. The original
// request still goes to Identity, which applies its own input validation.
export const isCampusId = value => ['number', 'string'].includes(typeof value) && /^\d+$/.test(value) &&
  Number.isSafeInteger(+value) && +value > 0

function campusIds(value) {
  if (value == null) return []
  if (typeof value !== 'string') return value
  const raw = value.trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
  } catch { /* Comma-separated IDs are also supported. */ }
  return raw.split(',')
}

export function parseCampusSelection(userIds, operationScope) {
  const ids = campusIds(userIds)
  if (!Array.isArray(ids)) return { error: 'user_ids 必须为数组' }
  if (!ids.every(isCampusId)) return { error: 'user_ids 仅允许正整数' }
  const requested = [...new Set(ids.map(Number))]
  const scope = String(operationScope ?? '').trim().toLowerCase()
  const batch = requested.length !== 1 || ['batch', 'bulk', 'all'].includes(scope)
  return { requested, batch }
}

export const canManageCampus = roles => ['root', 'admin', 'manager'].some(role => roles.includes(role))

// Resolve conflicting assignments by the target's highest role. A manager
// can manage another manager individually, but never through a batch.
export function campusRole(actor, target) {
  if (target.includes('root') || !canManageCampus(actor)) return
  if (target.includes('admin')) return actor.includes('root') ? 'admin' : undefined
  if (target.includes('manager')) return 'manager'
  if (target.includes('user')) return 'user'
}

export const manageable = (actor, target) => campusRole(actor, target) !== undefined
export const canApplyCampusAction = (role, batch) => role !== undefined && (!batch || role === 'user')

// An omitted selection means all manageable accounts in query order. For an
// explicit selection, an inaccessible ID rejects the entire operation.
export function selectCampusTargets({ requested, batch }, members) {
  const targets = []
  const skipped = []
  for (const id of requested.length ? requested : members.keys()) {
    const member = members.get(id)
    if (!member) return { deniedId: id }
    const { user, role } = member
    if (canApplyCampusAction(role, batch)) targets.push(user)
    else skipped.push({ user_id: id, username: user.username, role, reason: '统一操作不处理 root/admin/manager 账号' })
  }
  return { targets, skipped }
}
