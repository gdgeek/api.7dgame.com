const levels = new Map([['root', 4], ['admin', 3], ['manager', 2], ['user', 1]])
export const roleLevel = role => levels.get(role)
export const highestLevel = roles => roles.reduce((n, role) => Math.max(n, roleLevel(role) ?? 0), 0)

// Permission to run an action is separate from authority over this target.
// Equal ranks are allowed except for root, which is always protected.
export function targetRestriction(actor, target) {
  if (target.includes('root')) return 'root'
  if (highestLevel(target) > highestLevel(actor)) return 'higher'
}
