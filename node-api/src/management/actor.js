import { error } from '../http.js'
import { localWriteGrants } from '../identity/authorization.js'
import { isId } from '../identity/common.js'
import { lockedGrants } from '../identity/rbac.js'
import { managementPermission } from '../identity/route-policy.js'
import { targetRoles } from '../identity/role-queries.js'
import { fail } from './contract.js'

export function actorDenied(ctx, status) {
  if (status === 401) error(401, 'Your request was made with invalid credentials.')
  return fail(ctx, 403, 2003, '没有权限执行此操作')
}

// Hash before taking locks. Creation only needs a shared lock on the
// operator. For a target write lock both accounts in numeric order.
export function actorWrite(ctx, action, work, { target, options, denied = status => actorDenied(ctx, status) }) {
  if (!isId(ctx.user?.id)) return denied(401)
  const route = 'v1/plugin-user/' + action
  const grants = localWriteGrants(ctx, route, managementPermission({ route }))
  const actor = +ctx.user.id
  const ids = target == null ? [actor] : [...new Set([actor, +target])].sort((a, b) => a - b)
  const lock = target == null ? 'FOR SHARE' : 'FOR UPDATE'
  return ctx.db.transaction(async db => {
    const accounts = await db.query('SELECT id,status FROM user WHERE id IN (?) ORDER BY id ' + lock, [ids])
    if (accounts.find(row => row.id === actor)?.status !== 10) return denied(401)
    const { assigned:roles } = await targetRoles(db, actor)
    const current = { ...ctx, db, user:{ ...ctx.user, roles } }
    if (!await lockedGrants(current, grants)) return denied(403)
    return work(current)
  }, options)
}

export function targetWrite(ctx, action, work, options) {
  return actorWrite(ctx, action, work, { target:ctx.body.id, options })
}
