import { now } from './common.js'

// The caller owns the transaction and checks whether the actor may assign
// the requested role. Only add missing roles, never a same-named permission.
export async function grantAccountRoles(db, id, role, current = []) {
  const roles = role === 'user' ? ['user'] : ['user', role]
  let success = 0
  for (const name of roles) {
    if (current.includes(name)) continue
    const { affectedRows } = await db.query(
      'INSERT INTO auth_assignment(item_name,user_id,created_at) SELECT name,?,? FROM auth_item WHERE name=? AND type=1',
      [String(id), now(), name])
    // INSERT ... SELECT succeeds with zero rows when the role is missing.
    if (affectedRows !== 1) throw new Error('Missing role configuration')
    success++
  }
  return { roles, success }
}

export async function replaceAccountRoles(db, id, role, current) {
  await db.query("DELETE FROM auth_assignment WHERE user_id=? AND item_name IN ('manager','admin') AND item_name<>?", [String(id), role])
  return grantAccountRoles(db, id, role, current)
}
