// Use the assignment column's collation, as in a single-user lookup. Cast
// only the numeric side so the text index still distinguishes '01' from '1'.
export const roleUserMatch = 'a.user_id=CAST(u.id AS CHAR CHARACTER SET ascii)'

// Writers protect a target by the matched role definition, as in Identity.
// Keep the original assignment spelling for managed profile responses.
// The caller locks the user row first, except during password preflight.
export async function targetRoles(db, id, { preflight = false } = {}) {
  const rows = await db.query(
    'SELECT a.item_name,i.name FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name AND i.type=1 WHERE a.user_id=?' +
    (preflight ? '' : ' LOCK IN SHARE MODE'), [String(id)])
  return { defined:rows.map(row => row.name), assigned:rows.map(row => row.item_name) }
}

async function groupedRoles(db, ids, field) {
  const result = new Map(ids.map(id => [String(id), []]))
  if (!ids.length) return result
  const rows = await db.query(
    `SELECT u.id AS user_id,a.item_name,i.name FROM auth_assignment a
     JOIN auth_item i ON i.name=a.item_name AND i.type=1
     JOIN user u ON ${roleUserMatch}
     WHERE u.id IN (?) ORDER BY u.id,a.item_name`, [ids])
  for (const row of rows) result.get(String(row.user_id))?.push(row[field])
  return result
}

// Directory endpoints expose the spelling stored on the assignment.
// Campus and author endpoints expose the name on the role definition.
export const rolesByUser = (db, ids) => groupedRoles(db, ids, 'item_name')
export const definedRolesByUser = (db, ids) => groupedRoles(db, ids, 'name')
