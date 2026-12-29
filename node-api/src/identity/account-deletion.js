import { contributorCheck } from './contributor-policy.js'

// Caller holds the target user row FOR UPDATE. Deleting it also deletes its
// files. An avatar FK would then cascade through another user's whole profile.
// Avatar writers hold a share lock on the same owner until the edit commits.
export async function deleteLockedAccount(db, id) {
  const { sql, values } = contributorCheck(id)
  if (await db.one(sql, values)) return false
  await db.query('UPDATE user_info p JOIN file f ON f.id=p.avatar_id SET p.avatar_id=NULL WHERE f.user_id=? AND p.user_id<>?',
    [id, id])
  // auth_assignment has a text account key and no user foreign key.
  await db.query('DELETE FROM auth_assignment WHERE user_id=?', [String(id)])
  const result = await db.query('DELETE FROM user WHERE id=?', [id])
  if (result.affectedRows !== 1) throw new Error('Account removal failed')
  return true
}
