import { hashPassword, isId, now, passwordErrors, randomKey, roleNames } from '../identity/common.js'
import { revokeUserSessions } from '../identity/auth.js'
import { fail, integer, invalid, missing, string } from './contract.js'
import { managed } from './queries.js'

const levels = new Map([['root', 4], ['admin', 3], ['manager', 2], ['user', 1]])
const level = roles => Math.max(0, ...roles.map(r => levels.get(r) ?? 0))
const assigned = role => role === 'user' ? ['user'] : ['user', role]
const optional = value => string(value).trim() || null
const hasUser = (db, name) => db.one('SELECT id FROM user WHERE username=?', [name])

const conflict = (ctx, msg) => fail(ctx, 409, 4002, msg)
const weak = (ctx, errors) => fail(ctx, 400, 4003, '密码不符合要求', { errors })

async function organizationIds(ctx, updating = false) {
  const raw = ctx.body.organization_ids
  if (raw === undefined) return updating ? null : []
  if (!Array.isArray(raw)) return fail(ctx, 422, 4220, 'organization_ids 必须为数组')
  if (raw.some(v => !['number', 'string'].includes(typeof v) || !/^\d+$/.test(v) || !Number.isSafeInteger(+v) || +v < 1)) {
    return fail(ctx, 422, 4220, 'organization_ids 仅允许正整数')
  }
  const ids = [...new Set(raw.map(Number))].sort((a, b) => a - b)
  if (ids.length && Number((await ctx.db.one('SELECT COUNT(*) AS n FROM organization WHERE id IN (?)', [ids])).n) !== ids.length) {
    return fail(ctx, 422, 4220, '存在无效的 organization_ids')
  }
  return ids
}

async function replaceOrganizations(db, id, ids) {
  await db.query('DELETE FROM user_organization WHERE user_id=?', [id])
  for (const org of ids) await db.query('INSERT INTO user_organization(user_id,organization_id) VALUES (?,?)', [id, org])
}

async function grantRoles(db, id, roles, existing = []) {
  for (const role of roles) {
    if (existing.includes(role)) continue
    await db.query('INSERT INTO auth_assignment(item_name,user_id,created_at) SELECT name,?,? FROM auth_item WHERE name=? AND type=1',
      [String(id), now(), role])
  }
}

async function insertUser(db, fields, role, ids = []) {
  const { insertId: id } = await db.query('INSERT INTO user SET ?', [fields])
  await db.query('INSERT INTO user_info(user_id) VALUES (?)', [id])
  await grantRoles(db, id, assigned(role))
  if (ids.length) await replaceOrganizations(db, id, ids)
  return { ...fields, id }
}

async function userFields(body) {
  const time = now()
  return { username: body.username, nickname: optional(body.nickname), email: optional(body.email), password_hash: await hashPassword(body.password),
    auth_key: randomKey(), status: integer(body.status ?? 10), created_at: time, updated_at: time }
}

export async function create(ctx) {
  const { body, db } = ctx
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  if (!string(body.username) || !string(body.password)) return invalid(ctx, '用户名和密码不能为空')
  const errors = passwordErrors(body.password, { username: body.username, email: optional(body.email) })
  if (errors.length) return weak(ctx, errors)
  if (await hasUser(db, body.username)) return conflict(ctx, '用户名已存在')
  try {
    const fields = await userFields(body)
    const row = await db.transaction(tx => insertUser(tx, fields, 'user', ids))
    return { code: 0, data: await managed(db, row, ['user']) }
  } catch {
    return fail(ctx, 500, 5000, '创建用户失败')
  }
}

export async function batch(ctx) {
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  const inputs = ctx.body.users
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100) return invalid(ctx, '用户数组长度必须在 1-100 之间')
  const operator = level(ctx.user.roles)
  const results = []
  let success = 0
  // Each row commits independently. Preserve input order even if validation fails.
  for (const [index, entry] of inputs.entries()) {
    const username = string(entry?.username).trim()
    const role = entry?.role
    const problem = error => results.push({ index, username, success: false, error })
    if (!username || Array.from(username).length > 64) {
      problem('用户名不能为空且不超过64字符')
      continue
    }
    const errors = passwordErrors(entry.password, { username, email: optional(entry.email) })
    if (errors.length) problem(errors.join('；'))
    else if (!levels.has(role) || role === 'root') problem('角色无效或不允许分配 root')
    else if (levels.get(role) > operator) problem('不能分配高于自身的角色')
    else if (await hasUser(ctx.db, username)) problem('用户名已存在')
    else {
      try {
        const fields = await userFields({ ...entry, username })
        const { id } = await ctx.db.transaction(tx => insertUser(tx, fields, role, ids))
        results.push({ index, username, success: true, id })
        success++
      } catch {
        problem('创建用户失败')
      }
    }
  }
  const data = { total: inputs.length, success, failed: inputs.length - success, results }
  return success ? { code: 0, data } : fail(ctx, 400, 4003, '批量创建失败，请查看失败详情', { data })
}

export async function update(ctx) {
  const { body, db } = ctx
  const row = isId(body.id) && await db.one('SELECT * FROM user WHERE id=?', [body.id])
  if (!row) return missing(ctx)
  const ids = await organizationIds(ctx, true)
  if (ids !== null && !Array.isArray(ids)) return ids
  if (!body.password && ids == null && !['nickname', 'email', 'status'].some(k => Object.hasOwn(body, k))) {
    return invalid(ctx, '没有要更新的字段')
  }
  const changed = {}
  if (body.password) {
    const errors = passwordErrors(body.password, row)
    if (errors.length) return weak(ctx, errors)
    changed.password_hash = await hashPassword(body.password)
  }
  for (const key of ['nickname', 'email', 'status']) {
    if (!Object.hasOwn(body, key)) continue
    const value = key === 'status' ? integer(body.status) : optional(body[key])
    if (value !== row[key]) changed[key] = value
  }
  try {
    await db.transaction(async tx => {
      if (Object.keys(changed).length) {
        changed.updated_at = now()
        await tx.query('UPDATE user SET ? WHERE id=?', [changed, row.id])
        await tx.query('INSERT INTO user_info(user_id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM user_info WHERE user_id=?)', [row.id, row.id])
      }
      if (ids !== null) await replaceOrganizations(tx, row.id, ids)
      if (changed.password_hash) await revokeUserSessions({ ...ctx, db: tx }, row.id)
    })
  } catch {
    return fail(ctx, 500, 5000, '更新用户失败')
  }
  return { code: 0, data: await managed(db, { ...row, ...changed }) }
}

export async function remove(ctx) {
  const { id } = ctx.body
  if (!isId(id)) return missing(ctx)
  if (+id === +ctx.user.id) return fail(ctx, 403, 2007, '不能删除当前登录用户')
  const result = await ctx.db.query('DELETE FROM user WHERE id=?', [id])
  return result.affectedRows ? { code: 0, message: '删除成功' } : missing(ctx)
}

export async function changeRole(ctx) {
  const { id, role } = ctx.body
  if (!levels.has(role)) return invalid(ctx, '无效的角色，有效值: root, admin, manager, user')
  if (role === 'root') return invalid(ctx, '不允许通过此接口分配 root 角色')
  if (!isId(id)) return missing(ctx)
  try {
    return await ctx.db.transaction(async db => {
      const target = await db.one('SELECT id,username,email,status,created_at,updated_at FROM user WHERE id=? FOR UPDATE', [id])
      if (!target) return missing(ctx)
      const roles = await roleNames(db, id)
      const operator = level(ctx.user.roles)
      if (roles.includes('root')) return fail(ctx, 403, 2006, 'root 用户角色不可修改')
      if (level(roles) > operator) return fail(ctx, 403, 2004, '不能修改比自己角色级别高的用户')
      if (levels.get(role) > operator) return fail(ctx, 403, 2005, '不能赋予高于自己角色级别的角色')
      const next = assigned(role)
      await db.query("DELETE FROM auth_assignment WHERE user_id=? AND item_name IN ('manager','admin') AND item_name<>?", [String(id), role])
      await grantRoles(db, id, next, roles)
      return { code: 0, data: { ...target, roles: next } }
    })
  } catch {
    return fail(ctx, 500, 5000, '角色修改失败')
  }
}
