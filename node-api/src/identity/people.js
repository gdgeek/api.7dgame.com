import { containsPattern } from '../sql-pattern.js'
import { readSnapshot } from '../database.js'
import { organizationsByUser, roleNames, rolesByUser } from './common.js'
import { avatarsByUser } from './profile.js'

const columns = ['id', 'username', 'nickname', 'email', 'created_at', 'email_verified_at']

function orderBy(sort) {
  const keys = String(sort ?? '').split(',').filter(key => columns.includes(key.replace(/^-/, '')))
  // Keep every explicit sort key. Use the final direction to break ties
  // consistently when MySQL changes plans between page offsets.
  if (!keys.includes('id') && !keys.includes('-id')) keys.push(keys.at(-1)?.startsWith('-') ? '-id' : 'id')
  return keys.map(key => key.startsWith('-') ? key.slice(1) + ' DESC' : key).join(',')
}

async function page(ctx) {
  const search = ctx.query.PersonSearch ?? {}
  const filters = []
  const params = []
  for (const name of ['id', 'status', 'created_at', 'updated_at']) {
    if (/^\d+$/.test(search[name])) { filters.push(name + '=?'); params.push(+search[name]) }
  }
  for (const name of ['username', 'nickname', 'email']) {
    if (typeof search[name] === 'string' && search[name]) {
      filters.push(name + ' LIKE ?')
      params.push(containsPattern(search[name]))
    }
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : ''
  const total = await ctx.db.one('SELECT COUNT(*) total FROM user' + where, params)
  const { limit, offset } = ctx.paginate(+total.total)
  return ctx.db.query('SELECT ' + columns.join(',') + ' FROM user' + where +
    ' ORDER BY ' + orderBy(ctx.query.sort) + ' LIMIT ? OFFSET ?', [...params, limit, offset])
}

const requestedFields = query => String(query.fields ?? '').split(',').filter(Boolean)
const select = (fields, row) => fields.length ? Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key))) : row

export function people(ctx) {
  return readSnapshot(ctx.db, db => directory({ ...ctx, db }))
}

async function directory(ctx) {
  const rows = await page(ctx)
  if (!rows.length) return []
  const ids = rows.map(row => row.id)
  const fields = requestedFields(ctx.query)
  const includes = key => !fields.length || fields.includes(key)
  const expand = String(ctx.query.expand ?? '').split(',')
  const roles = includes('roles') && await rolesByUser(ctx.db, ids)
  const avatars = includes('avatar') && await avatarsByUser(ctx, ids)
  const memberships = includes('organizations') && expand.includes('organizations') && await organizationsByUser(ctx.db, ids)
  return rows.map(row => {
    const key = String(row.id)
    if (roles) row.roles = roles.get(key)
    if (avatars) row.avatar = avatars.get(key) ?? null
    if (memberships) row.organizations = memberships.get(key)
    return select(fields, row)
  })
}

export function person(ctx) {
  const fields = requestedFields(ctx.query)
  const withRoles = !fields.length || fields.includes('roles')
  const read = async db => {
    const row = await db.one('SELECT nickname,username,id FROM user WHERE id=?', [ctx.params.id])
    if (!row) return null
    const result = { nickname:row.nickname, username:row.username }
    if (withRoles) result.roles = await roleNames(db, row.id)
    return select(fields, result)
  }
  return withRoles ? readSnapshot(ctx.db, read) : read(ctx.db)
}
