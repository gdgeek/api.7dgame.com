import { fileReferences } from '../assets/file-references.js'
import { authoredTables } from './contributor-policy.js'

// Schools and classes are organizational records, never personal uploads.
export const fileReferenceOwners = Object.freeze({
  ...Object.fromEntries(authoredTables.map(name => [name, 'author_id'])),
  user_info: 'user_id', group: 'user_id', space: 'user_id',
})
const links = fileReferences.filter(ref => ref.table !== 'user_info').map(({ table, column }) =>
  ({ table, column, owner:fileReferenceOwners[table] }))

export const fileConflict = Object.freeze({
  code: 4091, message: '删除账号会连带删除引用其文件的其他记录，请先处理关联。'
})

// Both links must cascade. An optional picture that already uses SET NULL
// does not endanger the referencing record. Avatars are detached separately.
const cascade = `FROM information_schema.KEY_COLUMN_USAGE k
  JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA
    AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
  WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_SCHEMA=DATABASE()
    AND k.REFERENCED_COLUMN_NAME='id' AND r.DELETE_RULE='CASCADE'`

// Under REPEATABLE READ the locking reads also protect missing references
// from concurrent inserts. Start with the account's files, using the child
// FK indexes for lookups. Identifiers come only from the fixed list above.
const conditions = links.map(({ table, column, owner }) =>
  "(k.TABLE_NAME='" + table + "' AND k.COLUMN_NAME='" + column +
  "' AND EXISTS (SELECT 1 FROM file f STRAIGHT_JOIN `" + table + "` c ON c." + column +
  "=f.id WHERE f.user_id=?" + (owner ? " AND c." + owner + "<>f.user_id" : "") + " FOR SHARE))")
const sql = `SELECT 1 AS blocked ${cascade} AND k.REFERENCED_TABLE_NAME='file'
    AND EXISTS (SELECT 1 ${cascade} AND k.TABLE_NAME='file' AND k.COLUMN_NAME='user_id'
      AND k.REFERENCED_TABLE_NAME='user')
    AND (${conditions.join(' OR ')}) LIMIT 1`

export function fileCheck(id) {
  return { sql, values: links.map(() => id) }
}
