import { now, isId } from './identity/common.js'
import { managementRoutes } from './management/dispatch.js'
import { fail } from './management/contract.js'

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

async function membership(ctx, bind) {
  const { body, db } = ctx
  if ([body.user_id, body.organization_id].some(v => v == null || v === '')) return fail(ctx, 400,4000,'缺少必要参数: user_id, organization_id')
  const uid = localId(body.user_id), org = localId(body.organization_id)
  const write = async tx => {
    const errors = {}
    if (!uid || (bind && !await tx.one('SELECT id FROM user WHERE id=? FOR UPDATE', [uid]))) {
      errors.user_id = ['User Id是无效的。']
    }
    if (!org || (bind && !await tx.one('SELECT id FROM organization WHERE id=? LOCK IN SHARE MODE', [org]))) {
      errors.organization_id = ['Organization Id是无效的。']
    }
    if (Object.keys(errors).length) return invalid(ctx, errors)
    if (bind) {
      await tx.query('INSERT INTO user_organization (user_id,organization_id) VALUES (?,?) ON DUPLICATE KEY UPDATE user_id=user_id',[uid,org])
    } else {
      await tx.query('DELETE FROM user_organization WHERE user_id=? AND organization_id=?',[uid,org])
    }
    return ok({ user_id: uid, organization_id: org })
  }
  // A missing link can always be unbound. Only binding needs both parents.
  return bind ? db.transaction(write) : write(db)
}

async function save(ctx, creating) {
  const { body, db } = ctx
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  const name = typeof body.name === 'string' ? body.name.toLowerCase().trim() : ''
  const errors = {}
  if (!title || [...title].length > 255) errors.title = [title ? 'Title只能包含至多255个字符。' : 'Title不能为空。']
  if (creating) {
    if ([...name].length > 64) errors.name = ['Name只能包含至多64个字符。']
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) errors.name = [name ? 'Name是无效的。' : 'Name不能为空。']
    // Yii validates uniqueness before INSERT. Avoid reserving an ID on a
    // known duplicate, while still handling races at the unique index.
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
  }
  if (!['number','string'].includes(typeof body.id) || body.id === '') return fail(ctx, 400,4000,'缺少必要参数: id')
  const id = localId(body.id)
  if (!id) return fail(ctx, 404,4004,'组织不存在')
  return db.transaction(async tx => {
    const row = await tx.one('SELECT id,title,name FROM organization WHERE id=? FOR UPDATE', [id])
    if (!row) return fail(ctx, 404,4004,'组织不存在')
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
