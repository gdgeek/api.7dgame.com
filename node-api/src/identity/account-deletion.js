import { contributorCheck, contributorConflict } from './contributor-policy.js'
import { fileCheck, fileConflict } from './account-files.js'
import { principalCheck, principalConflict, principalRules } from './account-schools.js'

// File-reference range locks must last through deletion, including gaps.
export const deletionOptions = Object.freeze({ isolation:'REPEATABLE READ' })

async function deletionConflict(db, id) {
  const attribution = contributorCheck(id)
  if (await db.one(attribution.sql, attribution.values)) return contributorConflict
  const files = fileCheck(id)
  if (await db.one(files.sql, files.values)) return fileConflict
  const schools = principalCheck(id, await db.query(principalRules))
  if (schools && await db.one(schools.sql, schools.values)) return principalConflict
}

// Caller holds the target user row FOR UPDATE. Finish all checks before
// detaching avatars or removing grants. Never delete a school implicitly.
export async function deleteLockedAccount(db, id) {
  const conflict = await deletionConflict(db, id)
  if (conflict) return conflict
  await db.query('UPDATE user_info p JOIN file f ON f.id=p.avatar_id SET p.avatar_id=NULL WHERE f.user_id=? AND p.user_id<>?',
    [id, id])
  // auth_assignment has a text account key and no user foreign key.
  await db.query('DELETE FROM auth_assignment WHERE user_id=?', [String(id)])
  const result = await db.query('DELETE FROM user WHERE id=?', [id])
  if (result.affectedRows !== 1) throw new Error('Account removal failed')
  return null
}
