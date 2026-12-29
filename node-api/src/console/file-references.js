import { fileReferences } from '../assets/file-references.js'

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
  const keys = await db.query(`SELECT k.TABLE_NAME AS childTable, k.COLUMN_NAME AS childColumn,
      k.CONSTRAINT_NAME AS name, k.REFERENCED_TABLE_SCHEMA=DATABASE() AS localTarget,
      k.REFERENCED_TABLE_NAME AS parentTable, k.REFERENCED_COLUMN_NAME AS parentColumn,
      r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete, t.ENGINE AS engine,
      c.COLUMN_TYPE AS definition, c.IS_NULLABLE AS nullable, c.EXTRA AS extra,
      (SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE s
         WHERE s.TABLE_SCHEMA=k.TABLE_SCHEMA AND s.TABLE_NAME=k.TABLE_NAME
           AND s.CONSTRAINT_NAME=k.CONSTRAINT_NAME) AS arity
    FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA
      AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=k.TABLE_SCHEMA AND t.TABLE_NAME=k.TABLE_NAME
    JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA=k.TABLE_SCHEMA
      AND c.TABLE_NAME=k.TABLE_NAME AND c.COLUMN_NAME=k.COLUMN_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME IN (?) AND k.COLUMN_NAME IN ('image_id','avatar_id')`,
    [targets.map(ref => ref.table)])
  const pending = []
  for (const target of targets) {
    const { table, column, field, original } = target
    const matches = keys.filter(k => k.childTable === table && k.childColumn === column)
    const k = matches[0]
    if (matches.length !== 1 || +k.arity !== 1 || +k.localTarget !== 1 || k.parentTable !== 'file' || k.parentColumn !== 'id' ||
        k.engine !== 'InnoDB' || k.definition !== 'int' || k.nullable !== 'YES' || k.extra ||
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
