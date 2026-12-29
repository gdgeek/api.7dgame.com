// A file may be both a resource attachment and a parent of unrelated rows.
// These are the baseline's foreign keys to file.id, including SET NULL links.
const references = [
  ['resource', 'file_id'], ['resource', 'image_id'],
  ['space', 'file_id'], ['space', 'image_id'], ['space', 'mesh_id'],
  ['user_info', 'avatar_id'], ['verse', 'image_id'], ['meta', 'image_id'],
  ['phototype', 'image_id'], ['group', 'image_id'],
  ['edu_class', 'image_id'], ['edu_school', 'image_id'],
]
const unused = references.map(([table, column]) =>
  'NOT EXISTS (SELECT 1 FROM `' + table + '` WHERE `' + column + '`=file.id FOR SHARE)').join(' AND ')

// Both callers hold the parent rows FOR UPDATE in this transaction. Returning
// a count lets an explicit delete distinguish a conflict from a successful delete.
export async function deleteUnusedLockedFiles(db, owner, ids) {
  const result = await db.query('DELETE FROM file WHERE user_id=? AND id IN (?) AND ' + unused, [owner, ids])
  return result.affectedRows
}

// Run after deleting the resources, in the same transaction. Lock the
// parent files first so new FK links wait. Locking reads see references
// committed since the transaction's first consistent read.
export async function removeUnusedResourceFiles(db, owner, resources) {
  const ids = [...new Set(resources.flatMap(row => [row.file_id, row.image_id]).filter(Boolean))].sort((a, b) => a - b)
  const batchSize = 200
  for (let start = 0; start < ids.length; start += batchSize) {
    const owned = await db.query('SELECT id FROM file WHERE user_id=? AND id IN (?) ORDER BY id FOR UPDATE',
      [owner, ids.slice(start, start + batchSize)])
    if (!owned.length) continue
    await deleteUnusedLockedFiles(db, owner, owned.map(row => row.id))
  }
}
