// Keep the author’s work. Check the live FK rule so a database
// that already clears attribution can keep deleting accounts normally.
export const authoredTables = Object.freeze(['resource', 'verse', 'meta', 'phototype'])
export const contributorConflict = Object.freeze({
  code: 4091, message: '删除账号会连带删除他人的作品或发布快照，请先处理关联。'
})

const links = [
  ...authoredTables.map(table => ({
    table, column: 'updater_id', from: table, where: 'updater_id=? AND author_id<>?'
  })),
  { table: 'snapshot', column: 'created_by', from: 'snapshot s JOIN verse v ON v.id=s.verse_id',
    where: 's.created_by=? AND v.author_id<>?' }
]

// The target account is locked for update. Read the latest committed links
// under either isolation level. All table and column names are constants.
const conditions = links.map(({ table, column, from, where }) =>
  "(k.TABLE_NAME='" + table + "' AND k.COLUMN_NAME='" + column +
  "' AND EXISTS (SELECT 1 FROM " + from + " WHERE " + where + " FOR SHARE))")
const sql = `SELECT 1 AS blocked FROM information_schema.KEY_COLUMN_USAGE k
  JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA
    AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
  WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_SCHEMA=DATABASE()
    AND k.REFERENCED_TABLE_NAME='user' AND k.REFERENCED_COLUMN_NAME='id'
    AND r.DELETE_RULE='CASCADE' AND (${conditions.join(' OR ')}) LIMIT 1`

export function contributorCheck(id) {
  return { sql, values: links.flatMap(() => [id, id]) }
}
