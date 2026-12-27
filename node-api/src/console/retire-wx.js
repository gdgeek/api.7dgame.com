// Trial maintenance only. First deploy compatible readers and drain legacy writers.
// DDL implicitly commits. The transaction helper pins a single connection, not
// a rollback boundary. Only a fully verified table is published by atomic rename.
import { connect } from '../database.js'
import { devBindingEnabled } from '../identity/mini-dev-binding.js'

const development = 'bujiaban_development'
const binding = 'wechat_mini_dev_binding'
const guard = 'wechat_dev_owner_guard'
const stage = guard + '_stage'
const rollback = guard + '_rollback'
const archive = 'wx_archive_pre_retire'
const snapshot = 'wx_snapshot_pre_retire'
const evidenceColumns = ['user_id', 'open_hash', 'exact_open_hash', 'subject_hash', 'union_hash']
const legacyColumns = ['id', 'wx_openid', 'token', 'user_id', 'created_at']
const managed = ['wx', archive, snapshot, guard, rollback, stage]
const shared = ['user', 'wechat', binding]
const writing = new Set(['prepare', 'archive', 'restore'])
const summaryPattern = /^(?:0|[1-9]\d*)(?::(?:0|[1-9]\d*)){2}$/
const hashPattern = /^[a-f0-9]{64}$/
class RetirementError extends Error {}

function requireCheck(condition, message = 'Unexpected retirement schema or state.') {
  if (!condition) throw new RetirementError(message)
}

function validate(env, mode, expected) {
  requireCheck(devBindingEnabled(env), 'Requires the configured development trial.')
  requireCheck(writing.has(mode) || mode === 'preview' || mode === 'verify', 'Unknown maintenance mode.')
  if (writing.has(mode) || expected !== undefined) {
    requireCheck(typeof expected === 'string' && summaryPattern.test(expected), 'Expected total:owned:users required.')
  }
}

async function inventory(db) {
  const actual = await db.one('SELECT DATABASE() AS db, @@session.autocommit AS auto_commit')
  requireCheck(actual.db === development && +actual.auto_commit === 1, 'Unexpected database or session.')
  const known = [...shared, ...managed]
  const tables = await db.query(
    'SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES ' +
    'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)', [known])
  const names = new Set(tables.map(t => t.name))
  requireCheck(shared.every(name => names.has(name)) && tables.every(t => known.includes(t.name) && t.engine === 'InnoDB'))
  requireCheck(!await db.one('SELECT 1 FROM information_schema.TRIGGERS ' +
    'WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (?) LIMIT 1', [managed]), 'Unexpected trigger.')
  requireCheck(!await db.one('SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE ' +
    '(REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IN (?)) OR ' +
    '(TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) AND REFERENCED_TABLE_NAME IS NOT NULL) LIMIT 1',
  [managed, [guard, rollback, stage, snapshot]]), 'Unexpected foreign key.')

  const columns = await db.query('SELECT TABLE_NAME AS tbl,COLUMN_NAME AS col,COLUMN_KEY AS idx,' +
    'COLUMN_TYPE AS kind,IS_NULLABLE AS nullable,COLLATION_NAME AS collation_name ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) ORDER BY ORDINAL_POSITION', [managed])
  for (const name of managed.filter(name => names.has(name))) {
    const fields = columns.filter(c => c.tbl === name)
    const isGuard = [guard, rollback, stage].includes(name)
    const expected = isGuard ? evidenceColumns : legacyColumns
    requireCheck(fields.length === expected.length && fields.every((f, i) => f.col === expected[i]) &&
      fields[0].idx === 'PRI' && /^int(?:\(11\))?$/.test(fields[0].kind))
    if (isGuard) requireCheck(fields.slice(1).every(f => f.idx === 'UNI' && f.kind === 'char(64)' &&
      f.nullable === 'NO' && f.collation_name === 'ascii_bin'))
  }
  return names
}

// No raw identifiers or tickets leave MySQL. The transient row checksum detects
// source changes while acquiring locks and is never written into the guard.
const hashes = column => `SHA2(LOWER(TRIM(${column})),256) AS open_hash,
  SHA2(${column},256) AS exact_open_hash`
const valid = column => `COALESCE(CHAR_LENGTH(${column}) BETWEEN 16 AND 128
  AND OCTET_LENGTH(${column})=CHAR_LENGTH(${column}) AND ${column} NOT REGEXP '[^A-Za-z0-9_-]',0)`
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const ownerCheck = ok => requireCheck(ok, 'Legacy owner evidence is incomplete or ambiguous.')

async function inspect(db, source, expected) {
  const rows = await db.query(`SELECT user_id, ${hashes('wx_openid')}, ${valid('wx_openid')} AS valid_id,
    COALESCE(UNIX_TIMESTAMP(created_at)>0 AND created_at < NOW() - INTERVAL 7 DAY,0) AS aged,
    SHA2(JSON_ARRAY(id,HEX(wx_openid),HEX(token),user_id,UNIX_TIMESTAMP(created_at)),256) AS checksum
    FROM ${source} ORDER BY id`)
  requireCheck(rows.every(row => +row.aged === 1), 'Recent or undated legacy events remain.')
  const owned = rows.filter(row => row.user_id !== null)
  const owners = new Map()
  for (const row of owned) {
    const uid = +row.user_id
    ownerCheck(Number.isSafeInteger(uid) && uid > 0 && +row.valid_id === 1 &&
      (!owners.has(uid) || owners.get(uid).exact_open_hash === row.exact_open_hash))
    owners.set(uid, row)
  }
  const stats = { total: rows.length, owned: owned.length, users: owners.size }
  requireCheck(expected === undefined || expected === [stats.total,stats.owned,stats.users].join(':'),
    'Expected count mismatch. Preview again.')

  const profiles = await db.query(`SELECT id,status,${hashes('wx_openid')} FROM user`)
  const official = await db.query(`SELECT id,user_id,${hashes('openid')}, ${valid('unionid')} AS valid_union,
    SHA2(LOWER(TRIM(unionid)),256) AS union_hash,
    SHA2(JSON_ARRAY(id,user_id,HEX(openid),HEX(unionid)),256) AS owner_checksum FROM wechat`)
  const grants = await db.query(`SELECT user_id,subject_hash,union_hash FROM ${binding}`)
  const evidence = [], officialChecksums = []
  for (const [uid, old] of owners) {
    const { open_hash, exact_open_hash } = old
    const users = profiles.filter(row => row.open_hash === open_hash)
    ownerCheck(users.length === 1 && +users[0].id === uid && +users[0].status === 10 &&
      users[0].exact_open_hash === exact_open_hash)
    const matches = official.filter(row => row.open_hash === open_hash)
    const current = matches[0]
    ownerCheck(matches.length === 1 && +current.id > 0 && current.exact_open_hash === exact_open_hash &&
      +current.valid_union === 1 && +current.user_id > 0 &&
      profiles.some(row => +row.id === +current.user_id && +row.status === 10))
    // A distinct official account may co-exist. Never claim it or change its owner.
    ownerCheck(!official.some(row => row.id !== current.id && (row.union_hash === current.union_hash ||
      +row.user_id === uid || +row.user_id === +current.user_id)))
    const links = grants.filter(row => +row.user_id === uid || row.union_hash === current.union_hash)
    ownerCheck(links.length === 1 && +links[0].user_id === uid && links[0].union_hash === current.union_hash &&
      hashPattern.test(links[0].subject_hash) && grants.filter(row => row.subject_hash === links[0].subject_hash).length === 1)
    // Even a change between two valid official owners must stop a pending switch.
    officialChecksums.push(current.owner_checksum)
    evidence.push([uid, open_hash, exact_open_hash, links[0].subject_hash, current.union_hash])
  }
  evidence.sort((a,b) => a[0]-b[0])
  return { stats, evidence, officialChecksums, checksums: rows.map(row => row.checksum) }
}

async function verifyGuard(db, name, evidence) {
  const rows = await db.query(`SELECT ${evidenceColumns.join(',')} FROM ${name} ORDER BY user_id`)
  requireCheck(same(rows.map(row => evidenceColumns.map(col => row[col])), evidence), 'Guard verification failed.')
}

async function verifySnapshot(db, source, total) {
  const count = await db.one(`SELECT COUNT(*) AS n FROM ${snapshot}`)
  const differences = legacyColumns.map(col =>
    `NOT (CAST(${source}.${col} AS BINARY) <=> CAST(${snapshot}.${col} AS BINARY))`)
  requireCheck(+count.n === total && !await db.one(`SELECT 1 FROM ${source} LEFT JOIN ${snapshot}
    ON ${source}.id=${snapshot}.id WHERE ${differences.join(' OR ')} LIMIT 1`), 'Snapshot verification failed.')
}

const createStage = `CREATE TABLE ${stage} (user_id INT NOT NULL PRIMARY KEY,
  ${evidenceColumns.slice(1).map(name => name + ' CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE').join(',\n  ')}
) ENGINE=InnoDB`

function stateOf(names) {
  requireCheck(names.has('wx') !== names.has(archive) && !names.has(stage) && !(names.has(guard) && names.has(rollback)))
  if (names.has(archive)) {
    requireCheck(names.has(guard) && names.has(snapshot))
    return 'archived'
  }
  if (names.has(rollback)) return 'restored'
  requireCheck(!names.has(snapshot))
  return names.has(guard) ? 'prepared' : 'legacy'
}

function transition(state, mode) {
  if (mode === 'prepare' && state === 'legacy') return [[stage,guard]]
  if (mode === 'archive' && state === 'prepared') return [['wx',archive]]
  if (mode === 'restore' && state === 'prepared') return [[guard,rollback]]
  if (mode === 'restore' && state === 'archived') return [[archive,'wx'],[guard,rollback]]
  requireCheck(mode === 'preview' || (mode === 'verify' && state !== 'legacy') ||
    (mode === 'prepare' && ['prepared','archived'].includes(state)) ||
    (mode === 'archive' && state === 'archived') || (mode === 'restore' && state === 'restored'),
  'Unexpected maintenance sequence.')
  return []
}

async function checkedState(db, names, expected) {
  const state = stateOf(names)
  const source = names.has(archive) ? archive : 'wx'
  const data = await inspect(db, source, expected)
  if (names.has(guard)) await verifyGuard(db, guard, data.evidence)
  if (names.has(rollback)) await verifyGuard(db, rollback, data.evidence)
  if (names.has(snapshot)) await verifySnapshot(db, source, data.stats.total)
  return { state, ...data }
}

const rename = (db, pairs) => db.query('RENAME TABLE ' + pairs.map(([a,b]) => a + ' TO ' + b).join(', '))

async function withShortWaits(db, switchTables) {
  const original = await db.one('SELECT VERSION() AS version, @@session.lock_wait_timeout AS metadata_wait, ' +
    '@@session.innodb_lock_wait_timeout AS row_wait')
  // Older servers cannot rename under an explicit write lock. Do not create
  // staging tables before detecting that, and never fall back to an unlocked swap.
  const [major, minor, patch] = original.version.split('.').map(value => Number.parseInt(value, 10))
  requireCheck(major > 8 || (major === 8 && (minor > 0 || patch >= 13)), 'Locked switch requires MySQL 8.0.13 or later.')
  const set = 'SET SESSION lock_wait_timeout=?, SESSION innodb_lock_wait_timeout=?'
  await db.query(set, [Math.min(+original.metadata_wait, 3), Math.min(+original.row_wait, 3)])
  try { return await switchTables() }
  finally { await db.query(set, [+original.metadata_wait, +original.row_wait]) }
}

async function switchTables(db, mode, expected, names, before, pairs) {
  const building = mode === 'prepare' ? stage : mode === 'archive' ? snapshot : null
  if (building) {
    requireCheck(!names.has(building))
    await db.query(mode === 'prepare' ? createStage : `CREATE TABLE ${snapshot} LIKE wx`)
    names.add(building)
  }
  // The table set is fixed by the program. A competing CLI cannot replace a
  // destination table. LOCK TABLES implicitly commits the initial snapshot.
  // Keep ordinary reads available. Only renamed tables and the new copy
  // need exclusive access. READ still prevents concurrent changes to evidence.
  const exclusive = new Set([building, ...pairs.map(([from]) => from)])
  const locks = [...names].sort().map(name => '`' + name + (exclusive.has(name) ? '` WRITE' : '` READ'))
  await db.query('LOCK TABLES ' + locks.join(', '))
  try {
    const locked = await inventory(db)
    requireCheck(same([...names].sort(), [...locked].sort()))
    if (building) locked.delete(building)
    requireCheck(same(await checkedState(db, locked, expected), before), 'Source changed. No switch performed.')
    if (mode === 'prepare') {
      for (const values of before.evidence) {
        await db.query(`INSERT INTO ${stage} (${evidenceColumns.join(',')}) VALUES (?,?,?,?,?)`, values)
      }
      await verifyGuard(db, stage, before.evidence)
    } else if (mode === 'archive') {
      const cols = legacyColumns.join(',')
      await db.query(`INSERT INTO ${snapshot} (${cols}) SELECT ${cols} FROM wx`)
      await verifySnapshot(db, 'wx', before.stats.total)
    }
    await rename(db, pairs)
    try {
      const after = await checkedState(db, await inventory(db), expected)
      const state = { prepare: 'prepared', archive: 'archived', restore: 'restored' }[mode]
      requireCheck(same(after, { ...before, state }), 'Source changed during switch.')
      return after
    } catch (err) {
      // DDL does not roll back. Reverse the entire name swap, keeping every copy.
      try { await rename(db, pairs.map(([a,b]) => [b,a])) }
      catch { throw new RetirementError('Switch could not be verified or reversed. Keep writers offline.') }
      throw err
    }
  } finally {
    await db.query('UNLOCK TABLES')
  }
}

export async function retireWx(db, env, mode = 'preview', expected) {
  validate(env, mode, expected)
  try {
    return await db.transaction(async tx => {
      const names = await inventory(tx)
      const before = await checkedState(tx, names, expected)
      const pairs = transition(before.state, mode)
      const result = pairs.length
        ? await withShortWaits(tx, () => switchTables(tx, mode, expected, names, before, pairs))
        : before
      const active = ['prepared','archived'].includes(result.state)
      return { mode, state: result.state, ...result.stats, guard: active ? result.evidence.length : 0,
        changed: pairs.length > 0 }
    }, { isolation: 'REPEATABLE READ' })
  } catch (err) {
    if (err instanceof RetirementError) throw err
    throw new RetirementError('Database operation failed. Inspect maintenance state before retrying.')
  }
}

if (import.meta.main) {
  let service
  try {
    const [mode = 'preview', ...args] = process.argv.slice(2)
    const expected = args.find(arg => arg.startsWith('--expected='))?.slice('--expected='.length)
    const confirmed = args.includes('--confirm=' + development)
    requireCheck(writing.has(mode) ? confirmed && args.length === 2 && expected !== undefined :
      args.length === (expected === undefined ? 0 : 1), 'Invalid maintenance arguments or missing confirmation.')
    validate(process.env, mode, expected)
    service = connect({ ...process.env, MYSQL_POOL_SIZE: '1' })
    try { console.log(JSON.stringify(await retireWx(service.db, process.env, mode, expected))) }
    finally { await service.close() }
  } catch (err) {
    console.error(err instanceof RetirementError ? err.message : 'Development maintenance unavailable.')
    process.exitCode = 1
  }
}
