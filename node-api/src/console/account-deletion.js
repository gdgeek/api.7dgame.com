import { fileReferences } from '../assets/file-references.js'
import { authoredTables } from '../identity/contributor-policy.js'
import { referenceRules, requireReference } from './reference-rules.js'

const owners = {
  ...Object.fromEntries(authoredTables.map(name => [name, 'author_id'])),
  user_info: 'user_id', group: 'user_id', space: 'user_id',
}

function effect(rule) {
  if (rule === 'CASCADE') return 'cascade'
  if (rule === 'SET NULL') return 'set-null'
  if (rule === 'RESTRICT' || rule === 'NO ACTION') return 'restrict'
  throw new Error('Unsupported delete rule.')
}

// Count known relationships, not distinct objects. An image and an editor
// can point to the same account. Do not infer ownership of schools or classes.
export async function accountDeletionPlan(db, id) {
  return db.transaction(async tx => {
    const account = await tx.one('SELECT (SELECT COUNT(*) FROM file f WHERE f.user_id=u.id) AS files ' +
      'FROM user u WHERE u.id=?', [id])
    if (!account) throw new Error('Account not found.')
    const tables = [...new Set(['file', 'snapshot', ...fileReferences.map(ref => ref.table)])]
    const keys = await referenceRules(tx, tables)
    const fileRule = requireReference(keys, 'file', 'user_id', 'user').onDelete
    const principal = ['principal', 'principal_id'].filter(column =>
      keys.some(k => k.childTable === 'edu_school' && k.childColumn === column))
    if (principal.length !== 1) throw new Error('Unknown school principal relationship.')

    const references = []
    const checks = []
    const bindings = []
    function add(table, column, parent, from, condition, values) {
      const field = table + '.' + column
      const rule = requireReference(keys, table, column, parent).onDelete
      let action = effect(rule)
      if (field === 'user_info.avatar_id') action = 'clear-avatar'
      else if (parent === 'file' && fileRule !== 'CASCADE') action = 'file-retained'
      checks.push('SELECT ? AS field, ? AS effect, COUNT(*) AS n FROM ' + from + ' WHERE ' + condition)
      bindings.push(field, action, ...values)
    }
    for (const { table, column } of fileReferences) {
      const owner = owners[table]
      add(table, column, 'file', '`' + table + '` c JOIN file f ON f.id=c.' + column,
        'f.user_id=?' + (owner ? ' AND c.' + owner + '<>?' : ''), owner ? [id, id] : [id])
    }
    for (const table of authoredTables) {
      add(table, 'updater_id', 'user', table, 'updater_id=? AND author_id<>?', [id, id])
    }
    add('snapshot', 'created_by', 'user', 'snapshot s JOIN verse v ON v.id=s.verse_id',
      's.created_by=? AND v.author_id<>?', [id, id])
    add('edu_school', principal[0], 'user', 'edu_school', principal[0] + '=?', [id])
    const rows = await tx.query(checks.join(' UNION ALL '), bindings)
    for (const { field, effect, n } of rows) {
      if (+n) references.push({ field, count: +n, effect })
    }
    references.sort((a, b) => a.field.localeCompare(b.field, 'en'))
    return JSON.stringify({ dryRun: true, ownedFiles: +account.files, fileOwnerRule: fileRule, references })
  }, { isolation: 'REPEATABLE READ' })
}
