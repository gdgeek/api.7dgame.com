import { grantAccountRoles } from './role-assignment.js'

// New accounts own their user row before locking related records. Match
// Identity's isolation so checks for absent rows do not lock a shared gap
// between unrelated accounts that are being created concurrently.
export function newAccountTransaction(db, work) {
  return db.transaction(work, { isolation: 'READ COMMITTED' })
}

// Legacy associations may outlive a user. A conflict must roll back the new
// account without erasing, merging or disclosing the previous records.
export class ExistingAccountDataError extends Error {}

export async function initializeAccount(db, id, role) {
  if (!Number.isSafeInteger(id) || id < 1 ||
      await db.one('SELECT item_name FROM auth_assignment WHERE user_id=? LIMIT 1 FOR UPDATE', [String(id)]) ||
      await db.one('SELECT user_id FROM user_organization WHERE user_id=? LIMIT 1 FOR UPDATE', [id]) ||
      await db.one('SELECT user_id FROM user_info WHERE user_id=? LIMIT 1 FOR UPDATE', [id])) {
    throw new ExistingAccountDataError('Existing account data')
  }
  await db.query('INSERT INTO user_info(user_id) VALUES (?)', [id])
  await grantAccountRoles(db, id, role)
}
