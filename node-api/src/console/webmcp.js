import { now } from '../identity/common.js'
import { checkStorage } from '../scenes/publication.js'

const schemas = {
  p1: {
    version: 'm260911_230000_add_webmcp_write_receipts', label: 'WEBMCP_P1', table: 'webmcp_operation',
    columns: 'id actor_id operation_id target_type target_id action request_hash receipt created_at',
    create: `CREATE TABLE webmcp_operation (
      id BIGINT AUTO_INCREMENT PRIMARY KEY, actor_id INT NOT NULL, operation_id VARCHAR(36) NOT NULL,
      target_type VARCHAR(16) NOT NULL, target_id INT NOT NULL, action VARCHAR(20) NOT NULL,
      request_hash VARCHAR(71) NOT NULL, receipt TEXT NOT NULL, created_at INT NOT NULL) ENGINE=InnoDB`,
    indexes: { uq_webmcp_actor_operation: 'actor_id,operation_id' },
    routes: ['verse/publication', 'verse/operation', 'meta/operation'],
  },
  p2: {
    version: 'm260913_120000_add_scene_publication_history', label: 'WEBMCP_P2', table: 'scene_publication_revision',
    columns: 'id publication_version_id scene_id snapshot_id actor_id operation_id source_server_revision schema_version language canonical_body content_hash byte_length created_at',
    create: `CREATE TABLE scene_publication_revision (
      id BIGINT AUTO_INCREMENT PRIMARY KEY, publication_version_id VARCHAR(36) NOT NULL, scene_id INT NOT NULL,
      snapshot_id INT NOT NULL, actor_id INT NOT NULL, operation_id VARCHAR(36), source_server_revision VARCHAR(71) NOT NULL,
      schema_version INT NOT NULL, language VARCHAR(8) NOT NULL, canonical_body MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      content_hash VARCHAR(71) NOT NULL, byte_length INT NOT NULL, created_at INT NOT NULL)
      ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    indexes: { uq_publication_version: 'publication_version_id', uq_publication_actor_operation: 'actor_id,operation_id', ix_publication_scene_id: 'scene_id,id' },
    routes: ['verse/publications', 'verse/publication-version'],
  },
  authoring: {
    version: 'm260917_010000_add_webmcp_authoring_tasks', label: 'WEBMCP_Authoring', table: 'webmcp_authoring_task',
    columns: 'task_id actor_id name plan progress revision lease_id lease_until created_at updated_at',
    create: `CREATE TABLE webmcp_authoring_task (
      task_id VARCHAR(36) NOT NULL PRIMARY KEY, actor_id INT NOT NULL, name VARCHAR(120) NOT NULL, plan MEDIUMTEXT NOT NULL,
      progress MEDIUMTEXT NOT NULL, revision INT NOT NULL, lease_id VARCHAR(36), lease_until INT NOT NULL DEFAULT 0,
      created_at INT NOT NULL, updated_at INT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    indexes: { idx_webmcp_task_actor_updated: 'actor_id,updated_at' },
    routes: ['index', 'view', 'create', 'claim', 'checkpoint'].map(action => 'authoring-task/' + action)
      .concat('meta/create-operation', 'verse/create-operation'),
  },
}

export const tableInfo = (db, name) => db.one(
  'SELECT ENGINE, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND BINARY TABLE_NAME=BINARY ?', [name])

async function inspect(db, schema, createIndexes = false) {
  const info = await tableInfo(db, schema.table)
  if (info?.ENGINE !== 'InnoDB' || info.TABLE_TYPE !== 'BASE TABLE') throw new Error('Missing InnoDB table ' + schema.table)
  const rows = await db.query('SELECT COLUMN_NAME,IS_NULLABLE,DATA_TYPE,COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [schema.table])
  const columns = new Map(rows.map(row => [row.COLUMN_NAME, row]))
  for (const key of schema.columns.split(' ')) {
    const row = columns.get(key)
    if (!row) throw new Error('Missing column ' + schema.table + '.' + key)
    if (schema === schemas.p2 && (row.IS_NULLABLE === 'YES') !== (key === 'operation_id')) throw new Error('Unexpected nullable field ' + key)
    if (key === 'canonical_body' && (!['mediumtext', 'longtext'].includes(row.DATA_TYPE) || row.COLLATION_NAME !== 'utf8mb4_bin')) {
      throw new Error('Publication body requires binary-collated UTF-8 storage of at least 8 MiB')
    }
  }
  const indexes = await db.query('SELECT INDEX_NAME,NON_UNIQUE,COLUMN_NAME,SUB_PART FROM information_schema.STATISTICS ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY SEQ_IN_INDEX', [schema.table])
  for (const [name, names] of Object.entries({ PRIMARY: schema === schemas.authoring ? 'task_id' : 'id', ...schema.indexes })) {
    const actual = indexes.filter(row => row.INDEX_NAME === name)
    const unique = name.startsWith('uq_') || name === 'PRIMARY'
    if (!actual.length && createIndexes && name !== 'PRIMARY') {
      await db.query('CREATE ' + (unique ? 'UNIQUE ' : '') + 'INDEX ' + name + ' ON ' + schema.table + ' (' + names + ')')
    } else if (actual.map(row => row.COLUMN_NAME).join(',') !== names || actual.some(row => +row.NON_UNIQUE === +unique || row.SUB_PART != null)) {
      throw new Error('Missing or unexpected index ' + name)
    }
  }
}

async function permissions(db, schema, apply) {
  if (apply && !await tableInfo(db, 'auth_item')) return
  const exists = async (name, route) => !!await db.one('SELECT 1 FROM auth_item WHERE name=?' + (route ? ' AND type=2' : ''), [name])
  for (const path of schema.routes) {
    const [controller, action] = path.split('/')
    const name = '@restful/v1/' + path
    const task = controller === 'authoring-task'
    const creation = action === 'create-operation'
    const text = task ? 'Access own WebMCP task evidence' : creation ? 'Read own object creation receipt' : 'Read WebMCP server evidence'
    if (apply && !await exists(name)) {
      await db.query('INSERT INTO auth_item(name,type,description,created_at,updated_at) VALUES (?,2,?,?,?)', [name, text, now(), now()])
    }
    if (!await exists(name, true)) throw new Error('Missing WebMCP route ' + name)
    const parents = task ? ['meta/create', 'meta/update', 'verse/create', 'verse/update'] :
      creation ? [controller + '/create'] : [controller + '/view', controller + '/update']
    for (const parentPath of parents) {
      const parent = '@restful/v1/' + parentPath
      if (!await exists(parent) || await db.one('SELECT 1 FROM auth_item_child WHERE parent=? AND child=?', [parent, name])) continue
      if (!apply) throw new Error('Missing WebMCP inheritance ' + name)
      await db.query('INSERT INTO auth_item_child(parent,child) VALUES(?,?)', [parent, name])
    }
  }
}

export async function webMigration(ctx, kind, action) {
  const { db } = ctx
  const schema = schemas[kind]
  const history = await tableInfo(db, 'migration')
  const applied = history && await db.one('SELECT 1 FROM migration WHERE version=?', [schema.version])
  if (applied) await inspect(db, schema)
  if (action === 'plan') return schema.label + '_MIGRATION=' + (applied ? 'ALREADY_APPLIED' : schema.version)
  if (action === 'verify') {
    if (!applied) throw new Error('P2 migration is not applied')
    await checkStorage(ctx)
    await permissions(db, schema, false)
    return 'WEBMCP_P2_STORAGE_AND_RBAC=READY'
  }
  if (!applied) {
    // MySQL DDL commits independently. Record the Yii migration only after validating
    // the table and indexes. Never drop evidence or run unrelated pending migrations.
    if (!history) {
      await db.query('CREATE TABLE migration(version VARCHAR(180) NOT NULL PRIMARY KEY, apply_time INT) ENGINE=InnoDB')
      await db.query("INSERT INTO migration(version,apply_time) VALUES('m000000_000000_base',?)", [now()])
    }
    if (!await tableInfo(db, schema.table)) await db.query(schema.create)
    await inspect(db, schema, true)
    await inspect(db, schema)
    await db.transaction(async tx => {
      await permissions(tx, schema, true)
      await tx.query('INSERT INTO migration(version,apply_time) VALUES(?,?)', [schema.version, now()])
    })
  }
  return schema.label + '_SCHEMA=READY'
}
