const levels = new Map([['root', 4], ['admin', 3], ['manager', 2], ['user', 1]])
export const roleLevel = role => levels.get(role)
export const highestLevel = roles => roles.reduce((n, role) => Math.max(n, roleLevel(role) ?? 0), 0)

// Both role editors replace only built-in roles. Use the definitions read
// under lock, ignoring the order, duplicates and unrelated custom roles.
export function matchesExpectedRoles(current, expected) {
  if (expected === undefined) return true
  if (!Array.isArray(expected) || expected.some(role => typeof role !== 'string')) return false
  for (const role of levels.keys()) {
    if (current.includes(role) !== expected.includes(role)) return false
  }
  return true
}

// Permission to run an action is separate from authority over this target.
// Equal ranks are allowed except for root, which is always protected.
export function targetRestriction(actor, target) {
  if (target.includes('root')) return 'root'
  if (highestLevel(target) > highestLevel(actor)) return 'higher'
}
