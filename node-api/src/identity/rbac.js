import { checkObjectRule } from './object-rules.js'
import { hasGrant, permissionCandidates, ruleType } from './rbac-policy.js'

export { ruleType }

// Used by read-only preflight to identify policies that cannot be evaluated
// by this release. Only follow ancestors of active routes and named grants.
export async function unsupportedRules(db, routes) {
  const names = [...new Set(routes.flatMap(route => permissionCandidates('/' + route)))]
  const rows = await db.query(`
    WITH RECURSIVE ancestors(name) AS (
      SELECT name FROM auth_item WHERE name IN (?) OR name LIKE 'organization.%'
        OR name LIKE 'user-management.%' OR name IN ('root','admin','manager','user')
      UNION DISTINCT
      SELECT c.parent FROM auth_item_child c JOIN ancestors a ON c.child=a.name
    )
    SELECT DISTINCT i.rule_name,b.data rule_data FROM ancestors a
      JOIN auth_item i ON a.name=i.name
      LEFT JOIN auth_rule b ON b.name=i.rule_name WHERE i.rule_name IS NOT NULL`,[names])
  return rows.filter(row => !ruleType(row.rule_data)).length
}

function permissionRows(db, userId, names, lock = false) {
  // DbManager rejects a user with no assignments before evaluating
  // any rule. This keeps object lookup errors private after revocation.
  // Traverse only paths leading to this permission. A rule on an intermediate
  // item matters as much as the one on the leaf. Unknown rules fail closed.
  return db.query(`
    WITH RECURSIVE ancestors(name) AS (
      SELECT name FROM auth_item WHERE name IN (?)
      UNION DISTINCT
      SELECT c.parent FROM auth_item_child c JOIN ancestors a ON c.child=a.name
    )
    SELECT i.name,i.rule_name,b.data rule_data,a.item_name,c.parent
    FROM ancestors r JOIN auth_item i ON i.name=r.name
    LEFT JOIN auth_rule b ON b.name=i.rule_name
    LEFT JOIN auth_assignment a ON a.item_name=i.name AND a.user_id=?
    LEFT JOIN auth_item_child c ON c.child=i.name
    WHERE EXISTS (SELECT 1 FROM auth_assignment WHERE user_id=?)` + (lock ? ' LOCK IN SHARE MODE' : ''),
    [names, userId, userId])
}

export async function can(ctx, permission) {
  if (!ctx.user || typeof permission !== 'string' || !permission) return false
  const names = permissionCandidates(permission)
  const rows = await permissionRows(ctx.db, String(ctx.user.id), names)
  return hasGrant(names, rows, name => checkObjectRule(ctx, name))
}

// Lock one graph but evaluate each requirement separately. A wildcard on a
// route must never satisfy a missing named grant, or vice versa.
export async function lockedGrants(ctx, permissions) {
  if (!permissions.length) return true
  const checks = permissions.map(permissionCandidates)
  const rows = await permissionRows(ctx.db, String(ctx.user.id), [...new Set(checks.flat())], true)
  for (const names of checks) {
    if (!await hasGrant(names, rows, name => checkObjectRule(ctx, name))) return false
  }
  return true
}
