import { error, HttpError } from '../http.js'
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

// Commands without a target account can share the actor lock. Membership
// and account writes lock both accounts once, in numeric order.
function lockedWrite(ctx, allowed, work, { target, options, denied = status => actorDenied(ctx, status) } = {}) {
  if (!isId(ctx.user?.id)) return denied(401)
  const actor = +ctx.user.id
  const ids = target == null ? [actor] : [...new Set([actor, +target])].sort((a, b) => a - b)
  const lock = target == null ? 'FOR SHARE' : 'FOR UPDATE'
  return ctx.db.transaction(async db => {
    const accounts = await db.query('SELECT id,status FROM user WHERE id IN (?) ORDER BY id ' + lock, [ids])
    if (accounts.find(row => row.id === actor)?.status !== 10) return denied(401)
    const { assigned:roles } = await targetRoles(db, actor)
    const current = { ...ctx, db, user:{ ...ctx.user, roles } }
    if (!await allowed(current)) return denied(403)
    return work(current, target == null ? undefined : accounts.find(row => row.id === +target))
  }, options)
}

export function actorWrite(ctx, route, work, settings) {
  const grants = localWriteGrants(ctx, route, managementPermission({ route }))
  return lockedWrite(ctx, current => lockedGrants(current, grants), work, settings)
}

// People routes always require the legacy route grant. A PersonRule denial
// ends the search even if a wildcard is also present. During a write, report
// the same revoked-grant response as the shared writer.
export function personWrite(ctx, action, target, work, options) {
  const allowed = async current => {
    try {
      return await lockedGrants(current, ['/v1/person/' + action])
    } catch (e) {
      if (e instanceof HttpError && e.status === 403) return false
      throw e
    }
  }
  return lockedWrite(ctx, allowed, work, { target, options })
}

export function targetWrite(ctx, action, work, options) {
  return actorWrite(ctx, 'v1/plugin-user/' + action, work, { target:ctx.body.id, options })
}
