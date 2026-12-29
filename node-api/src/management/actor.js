import { error } from '../http.js'
import { localWriteGrants } from '../identity/authorization.js'
import { isId } from '../identity/common.js'
import { lockedGrants } from '../identity/rbac.js'
import { managementPermission } from '../identity/route-policy.js'
import { targetRoles } from '../identity/role-queries.js'
import { fail } from './contract.js'

// Preflight and password hashing happen before the transaction. Lock both
// accounts in numeric order so two administrators can edit one another.
export function targetWrite(ctx, action, work, options) {
  if (!isId(ctx.user?.id)) error(401, 'Your request was made with invalid credentials.')
  const route = 'v1/plugin-user/' + action
  const grants = localWriteGrants(ctx, route, managementPermission({ route }))
  const actor = +ctx.user.id
  const ids = [...new Set([actor, +ctx.body.id])].sort((a, b) => a - b)
  return ctx.db.transaction(async db => {
    const accounts = await db.query('SELECT id,status FROM user WHERE id IN (?) ORDER BY id FOR UPDATE', [ids])
    if (accounts.find(row => row.id === actor)?.status !== 10) {
      error(401, 'Your request was made with invalid credentials.')
    }
    const { assigned:roles } = await targetRoles(db, actor)
    const current = { ...ctx, db, user:{ ...ctx.user, roles } }
    if (!await lockedGrants(current, grants)) return fail(ctx, 403, 2003, '没有权限执行此操作')
    return work(current)
  }, options)
}
