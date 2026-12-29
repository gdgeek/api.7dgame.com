import { accountSaveOptions, initializeAccount } from '../identity/account-initialization.js'
import { HttpError } from '../http.js'
import { actorDenied, actorWrite, targetWrite } from './actor.js'
import { deleteLockedAccount, deletionOptions } from '../identity/account-deletion.js'
import { AccountConflict, findUsername, writeAccountRow } from '../identity/account-conflict.js'
import { replaceAccountRoles } from '../identity/role-assignment.js'
import { targetRoles } from '../identity/role-queries.js'
import { accountTextValidator } from '../identity/account-text.js'
import { hashPassword, isId, now, randomKey } from '../identity/common.js'
import { passwordErrors } from '../identity/password-policy.js'
import { revokeUserSessions } from '../identity/auth.js'
import { fail, invalid, missing, stale, string, validStatus } from './contract.js'
import { addMemberships, matchesMemberships, organizationsExist, replaceMemberships } from './organization-memberships.js'
import { managed } from './queries.js'
import { highestLevel, matchesExpectedRoles, roleLevel, targetRestriction } from './role-policy.js'

const optional = value => string(value).trim() || null
const conflict = (ctx, field) => fail(ctx, 409, 4002, field === 'username' ? '用户名已存在' : '用户名或邮箱已存在')
const weak = (ctx, errors) => fail(ctx, 400, 4003, '密码不符合要求', { errors })
const missingOrganization = ctx => fail(ctx, 422, 4220, '存在无效的 organization_ids')

class OrganizationRemoved extends Error {}

async function organizationIds(ctx, { target, tx } = {}) {
  const raw = ctx.body.organization_ids
  if (raw === undefined) return target == null ? [] : null
  if (!Array.isArray(raw)) return fail(ctx, 422, 4220, 'organization_ids 必须为数组')
  if (raw.some(v => !['number', 'string'].includes(typeof v) || !/^\d+$/.test(v) || !Number.isSafeInteger(+v) || +v < 1)) {
    return fail(ctx, 422, 4220, 'organization_ids 仅允许正整数')
  }
  const ids = [...new Set(raw.map(Number))].sort((a, b) => a - b)
  if (!await organizationsExist(tx ?? ctx.db, ids, { lock:!!tx })) return missingOrganization(ctx)
  if (target != null && !await matchesMemberships(tx ?? ctx.db, target, ctx.body.expected_organization_ids, { preflight:!tx })) {
    return stale(ctx)
  }
  return ids
}

async function insertUser(db, fields, role, ids = []) {
  // Preflight precedes hashing. Each independent transaction must confirm
  // its own selection before creating any account data.
  if (!await organizationsExist(db, ids, { lock:true })) throw new OrganizationRemoved()
  const { insertId: id } = await writeAccountRow(db, fields, 'INSERT INTO user SET ?', [fields])
  await initializeAccount(db, id, role)
  await addMemberships(db, id, ids)
  return { ...fields, id }
}

async function userFields(body) {
  const time = now()
  return { username: body.username, nickname: optional(body.nickname), email: optional(body.email), password_hash: await hashPassword(body.password),
    auth_key: randomKey(), status: Number(body.status ?? 10), created_at: time, updated_at: time }
}

export async function create(ctx) {
  const { body, db } = ctx
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  if (!string(body.username) || !string(body.password)) return invalid(ctx, '用户名和密码不能为空')
  if (!validStatus(body.status)) return invalid(ctx, '账号状态无效')
  const errors = passwordErrors(body.password, { username: body.username, email: optional(body.email) })
  if (errors.length) return weak(ctx, errors)
  const accepts = accountTextValidator(db)
  if (!await accepts.username(body.username)) return invalid(ctx, '用户名无效')
  if (await findUsername(db, body.username)) return conflict(ctx, 'username')
  try {
    if (!await accepts.nickname(optional(body.nickname))) return invalid(ctx, '昵称无效')
    if (!await accepts.email(optional(body.email))) return invalid(ctx, '邮箱无效')
    const fields = await userFields(body)
    return await actorWrite(ctx, 'v1/plugin-user/create-user', async ({ db:tx }) => {
      const row = await insertUser(tx, fields, 'user', ids)
      return { code: 0, data: await managed(tx, row, ['user']) }
    }, { options:accountSaveOptions })
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof OrganizationRemoved) return missingOrganization(ctx)
    if (error instanceof AccountConflict) return conflict(ctx, error.field)
    return fail(ctx, 500, 5000, '创建用户失败')
  }
}

const rankError = '不能分配高于自身的角色'

async function createBatchRow(ctx, entry, username, { ids, level, accepts }) {
  if (!username || Array.from(username).length > 64) return { error:'用户名不能为空且不超过64字符' }
  const errors = passwordErrors(entry.password, { username, email:optional(entry.email) })
  if (errors.length) return { error:errors.join('；') }
  if (!validStatus(entry.status)) return { error:'账号状态无效' }
  const { role } = entry
  if (!roleLevel(role) || role === 'root') return { error:'角色无效或不允许分配 root' }
  if (roleLevel(role) > level) return { error:rankError }
  if (!await accepts.username(username)) return { error:'用户名无效' }
  if (await findUsername(ctx.db, username)) return { error:'用户名已存在' }
  try {
    if (!await accepts.nickname(optional(entry.nickname))) return { error:'昵称无效' }
    if (!await accepts.email(optional(entry.email))) return { error:'邮箱无效' }
    const fields = await userFields({ ...entry, username })
    return await actorWrite(ctx, 'v1/plugin-user/batch-create-users', ({ db, user }) => {
      if (roleLevel(role) > highestLevel(user.roles)) return { error:rankError }
      return insertUser(db, fields, role, ids)
    }, { options:accountSaveOptions, denied:status => ({ denied:status }) })
  } catch (error) {
    if (error instanceof HttpError) throw error
    return { error:error instanceof AccountConflict && error.field === 'username' ? '用户名已存在' : '创建用户失败' }
  }
}

export async function batch(ctx) {
  const ids = await organizationIds(ctx)
  if (!Array.isArray(ids)) return ids
  const inputs = ctx.body.users
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100) return invalid(ctx, '用户数组长度必须在 1-100 之间')
  const selection = { ids, level:highestLevel(ctx.user.roles), accepts:accountTextValidator(ctx.db) }
  const results = []
  let success = 0
  let stopped
  // Each row commits independently. Preserve earlier commits on revocation
  // without validating or looking up any remaining usernames.
  for (const [index, entry] of inputs.entries()) {
    const username = string(entry?.username).trim()
    const row = stopped ?? await createBatchRow(ctx, entry, username, selection)
    if (row.denied) {
      if (!success) return actorDenied(ctx, row.denied)
      stopped = { error:row.denied === 401 ? '当前账号已失效' : '没有权限执行此操作' }
    }
    const error = stopped?.error ?? row.error
    if (error) results.push({ index, username, success:false, error })
    else {
      results.push({ index, username, success:true, id:row.id })
      success++
    }
  }
  const data = { total: inputs.length, success, failed: inputs.length - success, results }
  return success ? { code: 0, data } : fail(ctx, 400, 4003, '批量创建失败，请查看失败详情', { data })
}

const editable = ['nickname', 'email', 'status']

function profileChanges(body, current) {
  const changes = {}
  for (const key of editable) {
    if (!Object.hasOwn(body, key)) continue
    const value = key === 'status' ? Number(body.status) : optional(body[key])
    if (value !== current[key]) changes[key] = value
  }
  // Verification belongs to the address that was verified, as in Identity.
  if (Object.hasOwn(changes, 'email')) changes.email_verified_at = null
  return changes
}

async function targetAccess(ctx, db, id, { preflight = false, assigning = false } = {}) {
  const roles = await targetRoles(db, id, { preflight })
  switch (targetRestriction(ctx.user.roles, roles.defined)) {
    case 'root': return { denial:fail(ctx, 403, 2006, assigning ? 'root 用户角色不可修改' : 'root 用户不可修改或删除') }
    case 'higher': return { denial:fail(ctx, 403, 2004, '不能修改比自己角色级别高的用户') }
  }
  return roles
}

// Use the same identifiers before hashing and again on the locked row.
function passwordUpdateErrors(body, { username, email }) {
  return passwordErrors(body.password, { username, email, newEmail:optional(body.email) })
}

export async function update(ctx) {
  const { body, db } = ctx
  if (!isId(body.id)) return missing(ctx)
  // Hash outside the write lock. Preserve the original order of validation
  // and recheck the account and organizations once the transaction starts.
  let passwordHash
  if (body.password) {
    const row = await db.one('SELECT id,username,email FROM user WHERE id=?', [body.id])
    if (!row) return missing(ctx)
    const { denial } = await targetAccess(ctx, db, row.id, { preflight:true })
    if (denial) return denial
    const ids = await organizationIds(ctx, { target:row.id })
    if (ids !== null && !Array.isArray(ids)) return ids
    if (!validStatus(body.status)) return invalid(ctx, '账号状态无效')
    const errors = passwordUpdateErrors(body, row)
    if (errors.length) return weak(ctx, errors)
    passwordHash = await hashPassword(body.password)
  }
  try {
    return await targetWrite(ctx, 'update-user', async operator => {
      const tx = operator.db
      const current = await tx.one(
        'SELECT id,username,nickname,email,status,created_at,updated_at FROM user WHERE id=? FOR UPDATE', [body.id])
      if (!current) return missing(ctx)
      const { denial, assigned } = await targetAccess(operator, tx, current.id)
      if (denial) return denial
      const ids = await organizationIds(ctx, { target:current.id, tx })
      if (ids !== null && !Array.isArray(ids)) return ids
      if (!passwordHash && ids === null && !editable.some(key => Object.hasOwn(body, key))) {
        return invalid(ctx, '没有要更新的字段')
      }
      if (!validStatus(body.status)) return invalid(ctx, '账号状态无效')
      const { id } = current
      const changes = profileChanges(body, current)
      if (passwordHash) {
        const errors = passwordUpdateErrors(body, current)
        if (errors.length) return weak(ctx, errors)
        changes.password_hash = passwordHash
      }
      const accepts = accountTextValidator(tx)
      if (!await accepts.nickname(changes.nickname)) return invalid(ctx, '昵称无效')
      if (!await accepts.email(changes.email)) return invalid(ctx, '邮箱无效')
      if (Object.keys(changes).length) {
        changes.updated_at = now()
        await writeAccountRow(tx, { email:changes.email, id }, 'UPDATE user SET ? WHERE id=?', [changes, id])
        await tx.query('INSERT INTO user_info(user_id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM user_info WHERE user_id=?)', [id, id])
      }
      if (ids !== null) await replaceMemberships(tx, id, ids)
      const data = await managed(tx, { ...current, ...changes }, assigned)
      if (passwordHash) await revokeUserSessions({ ...ctx, db: tx }, id)
      return { code: 0, data }
    }, accountSaveOptions)
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (error instanceof AccountConflict) return conflict(ctx, error.field)
    return fail(ctx, 500, 5000, '更新用户失败')
  }
}

export async function remove(ctx) {
  const { id } = ctx.body
  if (!isId(id)) return missing(ctx)
  if (+id === +ctx.user.id) return fail(ctx, 403, 2007, '不能删除当前登录用户')
  return targetWrite(ctx, 'delete-user', async operator => {
    const { db } = operator
    const target = await db.one('SELECT id FROM user WHERE id=? FOR UPDATE', [id])
    if (!target) return missing(ctx)
    const { denial } = await targetAccess(operator, db, target.id)
    if (denial) return denial
    const blocked = await deleteLockedAccount(db, target.id)
    if (blocked) return fail(ctx, 409, blocked.code, blocked.message)
    return { code: 0, message: '删除成功' }
  }, deletionOptions)
}

export async function changeRole(ctx) {
  const { id, role } = ctx.body
  if (!roleLevel(role)) return invalid(ctx, '无效的角色，有效值: root, admin, manager, user')
  if (role === 'root') return invalid(ctx, '不允许通过此接口分配 root 角色')
  if (!isId(id)) return missing(ctx)
  try {
    return await targetWrite(ctx, 'change-role', async operator => {
      const { db } = operator
      const target = await db.one('SELECT id,username,email,status,created_at,updated_at FROM user WHERE id=? FOR UPDATE', [id])
      if (!target) return missing(ctx)
      const { denial, defined } = await targetAccess(operator, db, target.id, { assigning:true })
      if (denial) return denial
      if (roleLevel(role) > highestLevel(operator.user.roles)) return fail(ctx, 403, 2005, '不能赋予高于自己角色级别的角色')
      if (!matchesExpectedRoles(defined, ctx.body.expected_roles)) return stale(ctx)
      const { roles: next } = await replaceAccountRoles(db, id, role, defined)
      return { code: 0, data: { ...target, roles: next } }
    })
  } catch (error) {
    if (error instanceof HttpError) throw error
    return fail(ctx, 500, 5000, '角色修改失败')
  }
}
