import { isDeepStrictEqual } from 'node:util'
import { readFile } from 'node:fs/promises'
import { digest, now } from '../identity/common.js'
import { expression } from './expression.js'
import { tableInfo } from './webmcp.js'
// Exported from Task51AppliedSchemaFingerprint::expectedManifest with the
// database set to "%db%" and an empty prefix. Object order is part of the hash.
import schema from './task51-schema.json' with { type: 'json' }

const version = 'm260828_170000_create_task51_stage_b_coordinator_tables'
const names = schema.tables.map(row => row.name)

async function checkServer(db) {
  const row = await db.one('SELECT VERSION() AS version,@@version_comment AS comment,REGEXP_LIKE(CHAR(97,98,99),CHAR(94,97)) AS regex')
  if (+row.regex !== 1) throw new Error('Task51 requires REGEXP_LIKE.')
  if (row.version === '8.0.30-cynos-3.1.17.002') {
    const kernel = await db.one('SELECT CYNOS_VERSION() AS f,@@CYNOS_VERSION AS v')
    if (kernel.f === '8.0.mysql_cynos.3.1.17.002' && kernel.f === kernel.v) return
  }
  const [major, minor, patch] = row.version.split('.').map(Number)
  if (!/^\d+\.\d+\.\d+$/.test(row.version) || major < 8 || (major === 8 && minor === 0 && patch < 19) ||
      !['MySQL Community Server - GPL', 'MySQL Enterprise Server - Commercial'].includes(row.comment)) {
    throw new Error('Unsupported Task51 database identity.')
  }
}

export async function fingerprint(db) {
  const { database } = await db.one('SELECT DATABASE() AS `database`')
  if (!database || database.length > 64) throw new Error('Missing database name.')
  const expected = { ...schema, database, foreignKeys: schema.foreignKeys.map(row => ({
    ...row, referencedSchema: database, uniqueSchema: database,
  })) }
  for (const name of names) await db.query('SELECT 1 FROM ' + name + ' LIMIT 0')
  async function check(section, sql, convert = row => row) {
    const rows = await db.query(sql + ' LIMIT 129', [names])
    if (rows.length !== expected[section].length) throw new Error('Unexpected Task51 schema size in ' + section)
    const candidates = new Map(expected[section].map(row => [JSON.stringify(row), row]))
    for (const item of rows) {
      let actual
      try { actual = convert(item) }
      catch (err) {
        const name = item.CONSTRAINT_NAME || item.TRIGGER_NAME
        throw new Error('Unable to parse Task51 ' + section + ' at ' + name, { cause: err })
      }
      const match = [...candidates.entries()].find(([, value]) => isDeepStrictEqual(actual, value))
      if (!match) throw new Error('Task51 schema mismatch in ' + section + ' at ' + (actual.name ?? actual.table))
      candidates.delete(match[0])
    }
  }
  const where = ' WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)'
  await check('tables', 'SELECT TABLE_NAME name,TABLE_TYPE type,ENGINE engine,TABLE_COLLATION AS `collation` FROM information_schema.TABLES' + where)
  await check('columns', 'SELECT * FROM information_schema.COLUMNS' + where, r => ({
    table: r.TABLE_NAME, name: r.COLUMN_NAME, position: +r.ORDINAL_POSITION, dataType: r.DATA_TYPE.toLowerCase(),
    unsigned: /\bunsigned\b/i.test(r.COLUMN_TYPE), zerofill: /\bzerofill\b/i.test(r.COLUMN_TYPE),
    characterLength: r.CHARACTER_MAXIMUM_LENGTH, characterOctetLength: r.CHARACTER_OCTET_LENGTH, datetimePrecision: r.DATETIME_PRECISION,
    nullable: r.IS_NULLABLE === 'YES', default: r.COLUMN_DEFAULT, charset: r.CHARACTER_SET_NAME, collation: r.COLLATION_NAME,
    extra: r.EXTRA.toLowerCase(), generation: r.GENERATION_EXPRESSION,
  }))
  await check('indexes', 'SELECT * FROM information_schema.STATISTICS' + where, r => ({
    table: r.TABLE_NAME, name: r.INDEX_NAME, unique: +r.NON_UNIQUE === 0, position: +r.SEQ_IN_INDEX,
    column: r.COLUMN_NAME, collation: r.COLLATION, subPart: r.SUB_PART, type: r.INDEX_TYPE,
    visible: r.IS_VISIBLE, expression: r.EXPRESSION,
  }))
  await check('constraints', `SELECT t.*,CAST(c.CHECK_CLAUSE AS CHAR CHARACTER SET utf8mb4) AS CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS t
    LEFT JOIN information_schema.CHECK_CONSTRAINTS c ON BINARY c.CONSTRAINT_SCHEMA=BINARY t.CONSTRAINT_SCHEMA
      AND BINARY c.CONSTRAINT_NAME=BINARY t.CONSTRAINT_NAME WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME IN (?)`, r => ({
    table: r.TABLE_NAME, name: r.CONSTRAINT_NAME, type: r.CONSTRAINT_TYPE, enforced: r.ENFORCED,
    check: r.CHECK_CLAUSE === null ? null : expression(r.CHECK_CLAUSE),
  }))
  await check('foreignKeys', `SELECT r.*,k.COLUMN_NAME,k.ORDINAL_POSITION,k.REFERENCED_TABLE_SCHEMA,
      k.REFERENCED_COLUMN_NAME,k.POSITION_IN_UNIQUE_CONSTRAINT FROM information_schema.REFERENTIAL_CONSTRAINTS r
    JOIN information_schema.KEY_COLUMN_USAGE k ON BINARY k.CONSTRAINT_SCHEMA=BINARY r.CONSTRAINT_SCHEMA
      AND BINARY k.CONSTRAINT_NAME=BINARY r.CONSTRAINT_NAME AND BINARY k.TABLE_NAME=BINARY r.TABLE_NAME
    WHERE r.CONSTRAINT_SCHEMA=DATABASE() AND r.TABLE_NAME IN (?)`, r => ({
    table: r.TABLE_NAME, name: r.CONSTRAINT_NAME, column: r.COLUMN_NAME, position: +r.ORDINAL_POSITION,
    referencedSchema: r.REFERENCED_TABLE_SCHEMA, referencedTable: r.REFERENCED_TABLE_NAME, referencedColumn: r.REFERENCED_COLUMN_NAME,
    uniqueSchema: r.UNIQUE_CONSTRAINT_SCHEMA, uniqueName: r.UNIQUE_CONSTRAINT_NAME, uniquePosition: +r.POSITION_IN_UNIQUE_CONSTRAINT,
    match: r.MATCH_OPTION, update: r.UPDATE_RULE, delete: r.DELETE_RULE,
  }))
  await check('triggers', `SELECT t.*,CAST(t.ACTION_STATEMENT AS CHAR CHARACTER SET utf8mb4) AS action_sql FROM information_schema.TRIGGERS t WHERE TRIGGER_SCHEMA=DATABASE() AND
    EVENT_OBJECT_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (?)`, r => ({
    name: r.TRIGGER_NAME, table: r.EVENT_OBJECT_TABLE, event: r.EVENT_MANIPULATION, timing: r.ACTION_TIMING,
    orientation: r.ACTION_ORIENTATION, order: +r.ACTION_ORDER,
    action: r.ACTION_CONDITION === null ? expression(r.action_sql, true) : null,
  }))
  await check('partitions', 'SELECT * FROM information_schema.PARTITIONS' + where, r => ({
    table: r.TABLE_NAME, partition: r.PARTITION_NAME, subpartition: r.SUBPARTITION_NAME,
    method: r.PARTITION_METHOD, submethod: r.SUBPARTITION_METHOD,
  }))
  return digest(JSON.stringify(expected))
}

export async function taskMigration(ctx, action) {
  if (!['plan', 'up'].includes(action)) throw new Error('Unsupported Task51 migration action.')
  const { db } = ctx
  await checkServer(db)
  const inspect = () => db.transaction(async tx => {
    await tx.query('SET SESSION lock_wait_timeout=20, SESSION innodb_lock_wait_timeout=20')
    await tx.query('SELECT 1 FROM migration LIMIT 0')
    const history = await tableInfo(tx, 'migration')
    if (history?.ENGINE !== 'InnoDB' || history.TABLE_TYPE !== 'BASE TABLE') throw new Error('Missing Task51 history authority.')
    const records = await tx.query('SELECT version,apply_time FROM migration WHERE version=? FOR SHARE', [version])
    if (!records.length) {
      for (const name of names) if (await tableInfo(tx, name)) throw new Error('Inconsistent Task51 history and schema.')
      return null
    }
    if (records.length !== 1 || records[0].version !== version || !(records[0].apply_time > 0)) throw new Error('Invalid Task51 migration record.')
    return fingerprint(tx)
  }, { isolation: 'REPEATABLE READ' })
  const sha = await inspect()
  if (action === 'plan') return sha
    ? 'TASK51_MIGRATION_SCHEMA_SHA256=' + sha + '\nTASK51_MIGRATION_PLAN=ALREADY_APPLIED'
    : 'TASK51_MIGRATION_PLAN=EXACT_ONE:' + version
  if (sha) return 'TASK51_MIGRATION_APPLY=ALREADY_APPLIED_NOOP\nTASK51_MIGRATION_SCHEMA_SHA256=' + sha

  // MySQL commits DDL independently. Plain CREATE prevents a second caller
  // from taking ownership of existing or partially applied evidence tables.
  const ddl = await readFile(new URL('./task51.sql', import.meta.url), 'utf8')
  const statements = ddl.trim().split(/;\s*/).filter(Boolean)
  const objects = [...names.map(name => 'TABLE ' + name), ...schema.triggers.map(t => 'TRIGGER ' + t.name).reverse()]
  if (statements.length !== objects.length || !objects.every((object, i) => statements[i].startsWith('CREATE ' + object))) {
    throw new Error('Incomplete Task51 migration file.')
  }
  for (const statement of statements) await db.query(statement)
  const applied = await db.transaction(async tx => {
    const hash = await fingerprint(tx)
    const record = await tx.query('INSERT INTO migration(version,apply_time) VALUES(?,?)', [version, now()])
    if (record.affectedRows !== 1) throw new Error('Missing Task51 migration record.')
    return hash
  }, { isolation: 'REPEATABLE READ' })
  if (await inspect() !== applied) throw new Error('Task51 migration history or schema changed after creation.')
  return 'TASK51_MIGRATION_APPLY=APPLIED_EXACT_ONE\nTASK51_MIGRATION_SCHEMA_SHA256=' + applied
}
