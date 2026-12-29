// Both maintenance commands validate the live relationships. Never use
// identifiers returned by information_schema to build executable SQL.
export async function referenceRules(db, tables) {
  return db.query(`SELECT k.TABLE_NAME AS childTable, k.COLUMN_NAME AS childColumn,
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
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME IN (?)`,
    [tables])
}

export function requireReference(keys, table, column, parent) {
  const matches = keys.filter(k => k.childTable === table && k.childColumn === column)
  const k = matches[0]
  if (matches.length !== 1 || +k.arity !== 1 || +k.localTarget !== 1 || k.parentTable !== parent ||
      k.parentColumn !== 'id' || k.engine !== 'InnoDB') {
    throw new Error('Missing or unsupported reference: ' + table + '.' + column)
  }
  return k
}
