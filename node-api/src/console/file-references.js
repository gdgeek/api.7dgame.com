import { fileReferences } from '../assets/file-references.js'
import { referenceRules, requireReference } from './reference-rules.js'

// SQL identifiers come only from the reviewed baseline list. Changing a
// constraint in one ALTER avoids leaving a table without its foreign key.
const targets = fileReferences.filter(ref => ref.legacyPreview).map(({ table, column }) => {
  const original = 'fk-' + table + '-' + column
  return { table, column, field: table + '.' + column, original, replacement: original + '-nullable' }
}).sort((a, b) => a.field.localeCompare(b.field, 'en'))

async function inspect(db) {
  if (Number((await db.one('SELECT @@SESSION.foreign_key_checks AS enabled')).enabled) !== 1) {
    throw new Error('Foreign key checks must be enabled.')
  }
  const keys = await referenceRules(db, targets.map(ref => ref.table))
  const pending = []
  for (const target of targets) {
    const { table, column, field, original } = target
    const k = requireReference(keys, table, column, 'file')
    if (k.definition !== 'int' || k.nullable !== 'YES' || k.extra ||
        (k.onDelete !== 'SET NULL' && (k.onDelete !== 'CASCADE' || k.name !== original || k.onUpdate !== 'NO ACTION'))) {
      throw new Error('Missing or unsupported file reference: ' + field)
    }
    if (k.onDelete === 'CASCADE') pending.push(target)
  }
  if (pending.length && await db.one('SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS ' +
      'WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME IN (?) LIMIT 1', [pending.map(ref => ref.replacement)])) {
    throw new Error('File reference constraint name already in use.')
  }
  for (const { table, column, field } of targets) {
    if (await db.one('SELECT 1 FROM `' + table + '` c LEFT JOIN file f ON f.id=c.' + column +
        ' WHERE c.' + column + ' IS NOT NULL AND f.id IS NULL LIMIT 1')) {
      throw new Error('Orphaned file reference: ' + field)
    }
  }
  return pending
}

export async function fileReferenceMigration(db, mode) {
  // Check every table before the first DDL. MySQL commits each table
  // separately, so a subsequent run must recognize partial completion.
  let pending = await inspect(db)
  const changed = []
  if (mode === 'up' && pending.length) {
    for (const { table, column, field, original, replacement } of pending) {
      await db.query('ALTER TABLE `' + table + '` DROP FOREIGN KEY `' + original +
        '`, ADD CONSTRAINT `' + replacement + '` FOREIGN KEY (`' + column + '`) REFERENCES `file` (`id`) ON DELETE SET NULL')
      changed.push(field)
    }
    pending = await inspect(db)
  }
  if (mode !== 'plan' && pending.length) throw new Error('Optional file references require SET NULL.')
  return JSON.stringify({ status: pending.length ? 'pending' : 'current', pending: pending.map(ref => ref.field), changed })
}
