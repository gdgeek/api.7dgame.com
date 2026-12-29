import { contributorCheck, contributorConflict } from './contributor-policy.js'
import { fileCheck, fileConflict } from './account-files.js'

// File-reference range locks must last through deletion, including gaps.
export const deletionOptions = Object.freeze({ isolation:'REPEATABLE READ' })

// Caller holds the target user row FOR UPDATE. Deleting it also deletes its
// files. An avatar FK would then cascade through another user's whole profile.
// Avatar writers hold a share lock on the same owner until the edit commits.
export async function deleteLockedAccount(db, id) {
  const attribution = contributorCheck(id)
  if (await db.one(attribution.sql, attribution.values)) return contributorConflict
  const files = fileCheck(id)
  if (await db.one(files.sql, files.values)) return fileConflict
  await db.query('UPDATE user_info p JOIN file f ON f.id=p.avatar_id SET p.avatar_id=NULL WHERE f.user_id=? AND p.user_id<>?',
    [id, id])
  // auth_assignment has a text account key and no user foreign key.
  await db.query('DELETE FROM auth_assignment WHERE user_id=?', [String(id)])
  const result = await db.query('DELETE FROM user WHERE id=?', [id])
  if (result.affectedRows !== 1) throw new Error('Account removal failed')
  return null
}
