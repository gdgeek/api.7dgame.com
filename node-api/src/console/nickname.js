// This opt-in conversion only applies to the original, unindexed nickname
// column. Do not edit the released baseline or rebuild its migration record.
const upgrade = 'ALTER TABLE `user` MODIFY COLUMN `nickname` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL'

async function inspect(db) {
  const field = await db.one(`SELECT t.ENGINE AS engine, c.COLUMN_TYPE AS definition,
      c.IS_NULLABLE AS nullable, c.COLUMN_DEFAULT AS defaultValue, c.EXTRA AS extra,
      c.COLUMN_COMMENT AS comment, c.CHARACTER_SET_NAME AS charset, c.COLLATION_NAME AS collation,
      EXISTS (SELECT 1 FROM information_schema.STATISTICS s
        WHERE s.TABLE_SCHEMA=c.TABLE_SCHEMA AND s.TABLE_NAME=c.TABLE_NAME
          AND (s.COLUMN_NAME=c.COLUMN_NAME OR s.COLUMN_NAME IS NULL)) AS indexed,
      EXISTS (SELECT 1 FROM information_schema.TABLE_CONSTRAINTS k
        WHERE k.TABLE_SCHEMA=c.TABLE_SCHEMA AND k.TABLE_NAME=c.TABLE_NAME
          AND k.CONSTRAINT_TYPE='CHECK') AS constrained
    FROM information_schema.COLUMNS c
    JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
    WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_NAME='user' AND c.COLUMN_NAME='nickname'`)
  if (!field || field.engine !== 'InnoDB' || field.definition !== 'varchar(255)') {
    throw new Error('Missing or unsupported user.nickname column.')
  }
  if (field.charset === 'utf8mb4') return 'current'
  if (field.charset !== 'utf8mb3' || field.collation !== 'utf8mb3_unicode_ci' ||
      field.nullable !== 'YES' || field.defaultValue !== null || field.extra || field.comment ||
      Number(field.indexed) !== 0 || Number(field.constrained) !== 0) {
    throw new Error('Unsupported user.nickname definition. Review the schema separately.')
  }
  return 'pending'
}

export async function nicknameMigration(db, mode) {
  let status = await inspect(db)
  const changed = mode === 'up' && status === 'pending'
  if (changed) {
    await db.query(upgrade)
    status = await inspect(db)
  }
  if (mode !== 'plan' && status !== 'current') throw new Error('user.nickname requires utf8mb4.')
  return JSON.stringify({ status, changed })
}
