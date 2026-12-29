import { now, isId } from './identity/common.js'
import { managementRoutes } from './management/dispatch.js'
import { actorWrite } from './management/actor.js'
import { fail, stale } from './management/contract.js'
import { targetRoles } from './identity/role-queries.js'
import { matchesMemberships } from './management/organization-memberships.js'
import { targetRestriction } from './management/role-policy.js'
import { columnTextError } from './mysql-text.js'

const ok = data => ({ code: 0, message: 'ok', data })
const parse = value => [...new Set((Array.isArray(value) ? value : String(value ?? '').split(','))
  .map(item => String(item).toLowerCase().trim()).filter(Boolean))]

const invalid = (ctx, errors) => fail(ctx, 422, 4220, '参数校验失败', { errors })

// Local clients can send padded decimal strings. Arrays and booleans must
// never turn into an account or organization ID through numeric coercion.
function localId(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value)
  return isId(value) ? Number(value) : 0
}

async function list({ db, query }) {
  const names = parse(query.names)
  return ok(await db.query('SELECT id,title,name FROM organization' + (names.length ? ' WHERE name IN (?)' : '') +
    ' ORDER BY title,id', names.length ? [names] : []))
}

function invalidMembership(ctx, user, organization) {
  const errors = {}
  if (!user) errors.user_id = ['User Id是无效的。']
  if (!organization) errors.organization_id = ['Organization Id是无效的。']
  return invalid(ctx, errors)
}

async function membership(ctx, bind) {
  const { body } = ctx
  if ([body.user_id, body.organization_id].some(v => v == null || v === '')) return fail(ctx, 400,4000,'缺少必要参数: user_id, organization_id')
  const uid = localId(body.user_id), org = localId(body.organization_id)
  if (!bind && (!uid || !org)) return invalidMembership(ctx, uid, org)
  return actorWrite(ctx, ctx.route, async ({ db:tx, user }, target) => {
    if (bind) {
      const organization = org && await tx.one('SELECT id FROM organization WHERE id=? LOCK IN SHARE MODE', [org])
      if (!target || !organization) return invalidMembership(ctx, target, organization)
    }
    const data = { user_id:uid, organization_id:org }
    // Unbinding an absent account remains an idempotent success.
    if (!target) return ok(data)
    const { defined } = await targetRoles(tx, uid)
    if (targetRestriction(user.roles, defined)) return fail(ctx, 403, 2003, '没有权限执行此操作')
    if (!await matchesMemberships(tx, uid, body.expected_organization_ids)) return stale(ctx)
    if (bind) {
      await tx.query('INSERT INTO user_organization (user_id,organization_id) VALUES (?,?) ON DUPLICATE KEY UPDATE user_id=user_id',[uid,org])
    } else {
      await tx.query('DELETE FROM user_organization WHERE user_id=? AND organization_id=?',[uid,org])
    }
    return ok(data)
  }, { target:uid || undefined })
}

async function titleErrors(db, title) {
  const issue = title ? await columnTextError(db, 'organization', 'title', title) : '不能为空。'
  return issue ? { title: ['Title' + issue] } : {}
}

async function save(ctx, creating) {
  const { body } = ctx
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  const name = typeof body.name === 'string' ? body.name.toLowerCase().trim() : ''
  if (creating) {
    return actorWrite(ctx, ctx.route, async ({ db }) => {
      const errors = await titleErrors(db, title)
      if ([...name].length > 64) errors.name = ['Name只能包含至多64个字符。']
      else if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) errors.name = [name ? 'Name是无效的。' : 'Name不能为空。']
      // Avoid reserving an ID for a known duplicate. The unique index
      // still decides when competing transactions submit the same name.
      const occupied = ['Name的值"' + name + '"已经被占用了。']
      if (!errors.name && await db.one('SELECT id FROM organization WHERE name=?',[name])) errors.name = occupied
      if (Object.keys(errors).length) return invalid(ctx, errors)
      try {
        const { insertId } = await db.query('INSERT INTO organization (title,name,created_at,updated_at) VALUES (?,?,?,?)',[title,name,now(),now()])
        return ok({id: insertId, title, name})
      } catch (e) {
        if (e.errno !== 1062) throw e
        return invalid(ctx, { name:occupied })
      }
    })
  }
  if (!['number','string'].includes(typeof body.id) || body.id === '') return fail(ctx, 400,4000,'缺少必要参数: id')
  const id = localId(body.id)
  if (!id) return fail(ctx, 404,4004,'组织不存在')
  return actorWrite(ctx, ctx.route, async ({ db:tx }) => {
    const row = await tx.one('SELECT id,title,name FROM organization WHERE id=? FOR UPDATE', [id])
    if (!row) return fail(ctx, 404,4004,'组织不存在')
    const errors = await titleErrors(tx, title)
    if (Object.keys(errors).length) return invalid(ctx, errors)
    await tx.query('UPDATE organization SET title=?,updated_at=? WHERE id=?',[title,now(),row.id])
    return ok({ ...row, title })
  })
}

export const routes = managementRoutes({
  'v1/organization/list': list,
  'v1/organization/create': ctx => save(ctx, true),
  'v1/organization/update': ctx => save(ctx, false),
  'v1/organization/bind-user': ctx => membership(ctx, true),
  'v1/organization/unbind-user': ctx => membership(ctx, false),
})
