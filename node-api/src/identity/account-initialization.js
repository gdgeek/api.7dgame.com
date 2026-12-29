import { grantAccountRoles } from './role-assignment.js'

// Account saves must first own the user row. This serializes saves of the
// same user, while READ COMMITTED prevents absent profile lookups from
// locking a shared index gap between unrelated accounts.
export const accountSaveOptions = Object.freeze({ isolation: 'READ COMMITTED' })

// Yii User::afterSave creates a missing profile even for partial updates.
// user_info.user_id is not unique. Call after locking or updating the user
// row in the same transaction to avoid duplicate profiles.
export async function ensureUserInfo(db, id) {
  if (!await db.one('SELECT id FROM user_info WHERE user_id=? LIMIT 1 FOR UPDATE', [id])) {
    await db.query('INSERT INTO user_info(user_id) VALUES(?)', [id])
  }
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
