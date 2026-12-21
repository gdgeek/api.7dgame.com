import { requireCredentials } from '../identity/auth.js'
import { forwardSharedWrite, sharedWrite } from '../identity/provider.js'
import { hashPassword, now, organizations, passwordErrors, roleNames } from '../identity/common.js'
import { assignResource, campusUpload } from './campus-upload.js'
import { importScene, parseZip, validatePackage } from './packages.js'

const privileged = ['root', 'admin', 'manager']
const highest = roles => privileged.find(r => roles.includes(r)) || 'user'
const positive = value => ['number', 'string'].includes(typeof value) && /^\d+$/.test(value) &&
  Number.isSafeInteger(+value) && +value > 0
const ok = data => ({ code: 0, message: 'ok', data })

function reject(ctx, status, message, data, code = status === 403 ? 2003 : 4220) {
  ctx.status(status)
  return { code, message, ...(data && { data }) }
}

function ids(input) {
  if (input == null || (typeof input === 'string' && !input.trim())) return []
  if (typeof input === 'string') {
    const raw = input.trim()
    let parsed
    try { parsed = JSON.parse(raw) } catch { /* also accept comma-separated IDs */ }
    input = Array.isArray(parsed) ? parsed : raw.split(',')
  }
  return input
}

export function manageable(actor, target) {
  if (target.includes('root')) return false
  if (actor.includes('root')) return ['admin', 'manager', 'user'].some(role => target.includes(role))
  return (actor.includes('admin') || actor.includes('manager')) && !target.includes('admin') &&
    (target.includes('manager') || target.includes('user'))
}

async function members(ctx, orgId, search) {
  const args = [orgId, ctx.user.id]
  let sql = 'SELECT DISTINCT u.id,u.username,u.nickname,u.email,u.created_at FROM user u ' +
    'JOIN user_organization o ON o.user_id=u.id WHERE o.organization_id=? AND u.id<>?'
  if (search) {
    sql += ' AND (u.username LIKE ? OR u.nickname LIKE ? OR u.email LIKE ?)'
    args.push(...Array(3).fill('%' + search.replace(/[\\%_]/g, '\\$&') + '%'))
  }
  const users = await ctx.db.query(sql + ' ORDER BY u.username,u.id', args)
  if (!users.length) return []
  const assignments = await ctx.db.query(
    'SELECT a.user_id,i.name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1 WHERE a.user_id IN (?)',
    [users.map(user => String(user.id))])
  const roleMap = new Map(users.map(user => [user.id, []]))
  for (const role of assignments) roleMap.get(+role.user_id)?.push(role.name)
  return users.map(user => ({ ...user, roles: roleMap.get(user.id) })).filter(user => manageable(ctx.user.roles, user.roles))
}

async function counts(db, userId) {
  return db.one('SELECT (SELECT COUNT(*) FROM verse WHERE author_id=?) verse_count, ' +
    '(SELECT COUNT(*) FROM resource WHERE author_id=?) resource_count, (SELECT COUNT(*) FROM meta WHERE author_id=?) meta_count',
  [userId, userId, userId])
}

async function listing(ctx, users) {
  const page = Math.max(1, parseInt(ctx.query.page ?? 1, 10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(ctx.query.pageSize ?? ctx.query['per-page'] ?? 20, 10) || 1))
  const list = users.slice((page - 1) * pageSize, page * pageSize)
  const rows = await Promise.all(list.map(async user => ({
    ...user, primary_role: highest(user.roles), organizations: await organizations(ctx.db, user.id),
    content_counts: await counts(ctx.db, user.id)
  })))
  return { ...ok(rows), pagination: { total: users.length, page, pageSize } }
}

async function preview(ctx, users) {
  const summary = { user_count: users.length, verse_count: 0, resource_count: 0, meta_count: 0, targets: [] }
  for (const user of users) {
    const amount = await counts(ctx.db, user.id)
    for (const [key, value] of Object.entries(amount)) summary[key] += Number(value)
    summary.targets.push({ user_id: user.id, username: user.username, ...amount })
  }
  return summary
}

async function clear(db, id) {
  // Scope both the read and delete to the same owner, irrespective of links to
  // other accounts' scenes. All modifications for one target share one transaction.
  const cleared = {}
  const links = {
    verse: ['manager', 'verse_code', 'verse_tags', 'verse_property', 'verse_space', 'group_verse', 'verse_meta'],
    meta: ['meta_code', 'meta_resource', 'verse_meta'],
    resource: ['meta_resource']
  }
  for (const [table, related] of Object.entries(links)) {
    const fields = table === 'resource' ? 'id,file_id,image_id' : 'id'
    const records = await db.query('SELECT ' + fields + ' FROM ' + table + ' WHERE author_id=? FOR UPDATE', [id])
    const ids = records.map(row => row.id)
    cleared[table + '_count'] = 0
    if (!ids.length) continue
    for (const reference of related) {
      await db.query('DELETE FROM ' + reference + ' WHERE ' + table + '_id IN (?)', [ids])
    }
    const result = await db.query('DELETE FROM ' + table + ' WHERE author_id=? AND id IN (?)', [id, ids])
    cleared[table + '_count'] = result.affectedRows
    if (table !== 'resource') continue
    for (const fileId of new Set(records.flatMap(row => [row.file_id, row.image_id]).filter(Boolean))) {
      await db.query('DELETE FROM file WHERE id=? AND user_id=? AND NOT EXISTS (SELECT 1 FROM resource WHERE file_id=? OR image_id=?)',
        [fileId, id, fileId, fileId])
    }
  }
  return { cleared }
}

const messages = {
  password: ['密码已更新', '密码更新失败'],
  'clear-content': ['资源和场景已清空', '清空失败'],
  'import-scene-zip': ['场景已导入', '导入失败'],
  'upload-resource': ['资源已上传', '上传失败']
}

async function apply(ctx, action, target, orgId, batch, prepared) {
  const { id: user_id, username } = target
  const [success, failure] = messages[action]
  const result = { user_id, username }
  try {
    let hash
    if (action === 'password') {
      const errors = passwordErrors(ctx.body.password, target)
      if (errors.length) return { ...result, success: false, message: '密码不符合要求', errors }
      hash = await hashPassword(ctx.body.password)
    }
    const extra = await ctx.db.transaction(async db => {
      const user = await db.one('SELECT u.id,u.status FROM user u JOIN user_organization o ON o.user_id=u.id WHERE u.id=? AND o.organization_id=? FOR UPDATE',
        [user_id, orgId])
      if (!user) throw new Error('Account changed')
      const roles = await roleNames(db, user_id)
      const actorRoles = await roleNames(db, ctx.user.id)
      if (!manageable(actorRoles, roles) || (batch && highest(roles) !== 'user')) throw new Error('Role changed')
      if (!actorRoles.includes('root') && !await db.one('SELECT 1 FROM user_organization WHERE user_id=? AND organization_id=?',
        [ctx.user.id, orgId])) throw new Error('Organization changed')
      if (action === 'password') {
        await db.query('UPDATE user SET password_hash=?,updated_at=? WHERE id=?', [hash, now(), user_id])
        // User::afterSave initializes the profile on the first save of older accounts.
        if (!await db.one('SELECT id FROM user_info WHERE user_id=? LIMIT 1 FOR UPDATE', [user_id])) {
          await db.query('INSERT INTO user_info(user_id) VALUES(?)', [user_id])
        }
        return {}
      }
      if (action === 'clear-content') return clear(db, user_id)
      if (action === 'upload-resource') return assignResource(db, user_id, prepared)
      const imported = await importScene({ ...ctx, db, user }, prepared, ctx.user.id)
      return { verse_id: imported.verseId, meta_id_map: imported.metaIdMap, resource_id_map: imported.resourceIdMap }
    })
    return { ...result, success: true, message: success, ...extra }
  } catch (err) {
    // Database errors may include credentials, uploaded data or raw statements.
    const detail = action === 'password' ? {} : { error: err.status && err.status < 500 ? err.message : failure }
    return { ...result, success: false, message: failure, ...detail }
  }
}

async function campus(ctx, action) {
  if (action === 'password') requireCredentials(ctx)
  if (!ctx.user) return reject(ctx, 401, '请先登录', null, 2001)
  if (highest(ctx.user.roles) === 'user') return reject(ctx, 403, '没有权限执行此操作')
  const list = action === 'users'
  const rawOrg = (list ? ctx.query : ctx.body).organization_id
  if (!positive(rawOrg)) return reject(ctx, 422, 'organization_id 必须为正整数')
  const orgId = +rawOrg
  if (!await ctx.db.one('SELECT 1 FROM organization WHERE id=?', [orgId])) return reject(ctx, 422, '组织不存在')
  if (!ctx.user.roles.includes('root') &&
      !await ctx.db.one('SELECT 1 FROM user_organization WHERE user_id=? AND organization_id=?', [ctx.user.id, orgId])) {
    return reject(ctx, 403, '不能管理非本组织账号')
  }
  if (list) return listing(ctx, await members(ctx, orgId, String(ctx.query.search ?? '').trim()))
  const raw = ids(ctx.body.user_ids)
  if (!Array.isArray(raw)) return reject(ctx, 422, 'user_ids 必须为数组')
  if (!raw.every(positive)) return reject(ctx, 422, 'user_ids 仅允许正整数')
  const requested = [...new Set(raw.map(Number))]
  const scope = String(ctx.body.operation_scope ?? '').trim().toLowerCase()
  const batch = requested.length !== 1 || ['batch', 'bulk', 'all'].includes(scope)
  const candidates = await members(ctx, orgId, '')
  const byId = new Map(candidates.map(user => [user.id, user]))
  const targets = []
  const skipped = []
  for (const id of requested.length ? requested : byId.keys()) {
    const user = byId.get(id)
    if (!user) return reject(ctx, 403, '存在不可管理的目标账号', { user_id: id })
    const role = highest(user.roles)
    if (batch && role !== 'user') {
      skipped.push({ user_id: id, username: user.username, role, reason: '统一操作不处理 root/admin/manager 账号' })
    } else {
      targets.push(user)
    }
  }
  if (!targets.length) return reject(ctx, 422, batch ? '统一操作没有可操作的普通用户' : '没有可操作的目标账号', null, 4221)
  const skips = { skipped_count: skipped.length, skipped_targets: skipped }
  if (action === 'clear-content-preview') return ok({ ...await preview(ctx, targets), ...skips })
  if (action === 'clear-content' && ctx.body.confirm !== true) return reject(ctx, 422, '清空资源和场景必须传入 confirm=true')
  if (action === 'password' && !ctx.body.password) return reject(ctx, 422, 'password 不能为空')
  // Keep the caller's original batch scope and IDs. Identity checks membership
  // and roles again while it holds the account lock for each change.
  if (action === 'password' && sharedWrite(ctx)) return forwardSharedWrite(ctx)
  let prepared
  if (action === 'import-scene-zip') {
    prepared = await parseZip(ctx)
    await validatePackage(ctx, prepared)
  }
  if (action === 'upload-resource') prepared = await campusUpload(ctx)
  const results = []
  for (const target of targets) results.push(await apply(ctx, action, target, orgId, batch, prepared))
  const success = results.filter(result => result.success).length
  return ok({ success_count: success, failed_count: results.length - success, ...skips, results })
}

export const campusRoutes = Object.fromEntries(['users', 'clear-content-preview', ...Object.keys(messages)]
  .map(action => ['v1/plugin-campus/' + action, ctx => campus(ctx, action)]))
