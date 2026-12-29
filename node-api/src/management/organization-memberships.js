// The caller validates and sorts the IDs, then owns the transaction for all
// batches. Keep each statement bounded without limiting the membership set.
const batchSize = 200

export async function organizationsExist(db, ids, { lock = false } = {}) {
  if (!ids.length) return true
  const count = 'SELECT COUNT(*) AS n FROM organization WHERE id IN (?)' + (lock ? ' LOCK IN SHARE MODE' : '')
  return Number((await db.one(count, [ids])).n) === ids.length
}

export async function addMemberships(db, userId, ids) {
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize)
    const values = batch.map(() => '(?,?)').join(',')
    await db.query('INSERT INTO user_organization(user_id,organization_id) VALUES ' + values,
      batch.flatMap(org => [userId, org]))
  }
}

export async function replaceMemberships(db, userId, ids) {
  await db.query('DELETE FROM user_organization WHERE user_id=?', [userId])
  await addMemberships(db, userId, ids)
}
