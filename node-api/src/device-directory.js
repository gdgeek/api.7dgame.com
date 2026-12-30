import { readSnapshot } from './database.js'
import { error } from './http.js'
import { containsPattern } from './sql-pattern.js'

export const eligibleDeviceAccount = "u.status=10 AND NOT EXISTS (SELECT 1 FROM auth_assignment a WHERE a.user_id=u.id AND a.item_name IN ('root','admin','manager'))"
const select = 'sn.id,sn.user_id,sn.original_user_id,sn.sn_tail,sn.enabled,sn.remark,sn.created_by,sn.created_at,sn.updated_at,sn.activated_at,sn.last_login_at,u.username,u.nickname,sn.device_uuid'
const from = ' FROM device_sn sn LEFT JOIN user u ON u.id=sn.user_id '
const serialize = row => {
  const revoked = row.user_id === null
  return { ...row, original_user_id: row.original_user_id ?? row.user_id, enabled: !revoked && !!row.enabled,
    status: revoked ? 'revoked' : !row.enabled ? 'disabled' : row.activated_at ? 'active' : 'pending',
    revocation_reason: revoked ? 'account_deleted' : null }
}

export function devicePage(db, { accounts, page, size, q, userId, status }) {
  const where = [accounts ? eligibleDeviceAccount : '1']
  const params = []
  if (q) {
    const fields = accounts ? ['u.username', 'u.nickname'] : ['sn.sn_tail','u.username','u.nickname','sn.device_uuid']
    where.push('(' + fields.map(f => f + ' LIKE ?').join(' OR ') + ')')
    params.push(...Array(fields.length).fill(containsPattern(q)))
  }
  if (!accounts && userId) {
    where.push('COALESCE(sn.user_id,sn.original_user_id)=?')
    params.push(userId)
  }
  if (!accounts && status) {
    const filters = {
      revoked:'sn.user_id IS NULL', disabled:'sn.user_id IS NOT NULL AND sn.enabled=0',
      pending:'sn.user_id IS NOT NULL AND sn.enabled=1 AND sn.activated_at IS NULL',
      active:'sn.user_id IS NOT NULL AND sn.enabled=1 AND sn.activated_at IS NOT NULL',
    }
    if (!Object.hasOwn(filters, status)) error(400, 'Invalid SN status.')
    where.push(filters[status])
  }
  const sql = (accounts ? ' FROM user u ' : from) + 'WHERE ' + where.join(' AND ')
  return readSnapshot(db, async tx => {
    const { total } = await tx.one('SELECT count(*) total' + sql, params)
    const rows = await tx.query('SELECT ' + (accounts ? 'u.id,u.username,u.nickname' : select) + sql +
      ' ORDER BY ' + (accounts ? 'u.id' : 'sn.id DESC') + ' LIMIT ? OFFSET ?', [...params, size, (page - 1) * size])
    return { items: accounts ? rows : rows.map(serialize), total: +total, page, page_size: size }
  })
}

// The caller supplies the connection so a write can read back its own update.
export async function readDevice(db, id) {
  const row = await db.one('SELECT ' + select + from + 'WHERE sn.id=?', [id])
  if (!row) error(404, 'SN not found.')
  return serialize(row)
}

export function deviceHistory(db, id) {
  return readSnapshot(db, async tx => {
    const device = await readDevice(tx, id)
    const records = await tx.query(
      "SELECT id,event_type,action,user_id,created_at,context FROM audit_log WHERE resource=? AND event_type='device_sn' ORDER BY id DESC LIMIT 100",
      ['device_sn/' + id])
    device.events = records.map(row => ({ ...row, context:JSON.parse(row.context) }))
    return device
  })
}
