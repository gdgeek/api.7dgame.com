import { devBindingEnabled } from '../identity/wechat-history.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { unsupportedRules } from '../identity/rbac.js'
import routes from '../routes.json' with { type: 'json' }
import { webMigration } from './webmcp.js'
import { nicknameMigration } from './nickname.js'
import { fileReferenceMigration } from './file-references.js'
import { accountDeletionPlan } from './account-deletion.js'
import { devRbacMigration } from './dev-rbac.js'

// Explicit ordering, no filesystem glob and no automatic discovery of scripts.
// A node: record in migration is proof of installation, not an instruction
// to run any of the old migrations. Keep specialist CLIs independent.
const upgrades = [['001-resource-subtitle'], ['002-experience-space', '002-experience-space-roles']]
const web = ['p1', 'p2', 'authoring']
const roles = ['root', 'admin', 'manager', 'user', 'developer']
const requiredLinks = [['root', '/*'], ['user', '基础操作'],
  ...['admin', 'root'].flatMap(role => ['user-management.list-users', 'organization.list'].map(name => [role, name]))]

async function source(name) {
  return (await readFile(new URL('../../db/' + name + '.sql', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
}

function statements(text) {
  // The files are deliberately limited to simple single statements. The
  // driver never enables multipleStatements or imports a user-provided file.
  if (!text.trim().endsWith(';')) throw new Error('Incomplete database script.')
  return text.trim().slice(0, -1).split(';').map(s => s.trim())
}

function step(name, sql, seed = '') {
  const version = 'node:' + name + ':' + createHash('sha256').update(sql).update('\0').update(seed).digest('hex')
  const ddl = statements(sql)
  const seeds = seed ? statements(seed) : []
  if (seeds.some(s => !/^INSERT INTO `auth_(rule|item|item_child)` /.test(s))) throw new Error('Unexpected seed statement.')
  const tables = ddl.map(s => {
    const table = /^CREATE TABLE `(\w+)` \(/.exec(s)?.[1]
    if (!table || !s.includes(') ENGINE=InnoDB')) throw new Error('Unexpected schema statement.')
    const columns = [...s.matchAll(/^  `(\w+)` /gm)].map(m => m[1])
    if (!columns.length) throw new Error('Missing database columns.')
    const unique = [...s.matchAll(/^  (?:PRIMARY KEY|UNIQUE KEY `\w+`) \(([`\w,]+)\)/gm)]
      .map(m => m[1].replaceAll('`', ''))
    return { table, columns, unique }
  })
  return { version, name, ddl, seeds, tables }
}

export async function databasePlan() {
  return [
    step('000-baseline', await source('baseline'), await source('roles')),
    ...await Promise.all(upgrades.map(async ([name, seed]) => step(name, await source(name), seed ? await source(seed) : ''))),
  ]
}

async function state(db, plan) {
  const rows = await db.query('SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()')
  const tables = new Map(rows.map(row => [row.TABLE_NAME, row.ENGINE]))
  const history = tables.get('migration') === 'InnoDB'
    ? await db.query("SELECT version,apply_time FROM migration WHERE version LIKE 'node:%' ORDER BY version") : []
  const valid = history.every((row, i) => row.version === plan[i]?.version && row.apply_time > 0)
  const status = !tables.size ? 'empty' : !history.length ? 'unmanaged' : !valid ? 'diverged' :
    history.length === plan.length ? 'current' : 'pending'
  return {
    status, tables: tables.size, applied: history.length,
    pending: ['empty', 'pending'].includes(status) ? plan.slice(history.length).map(s => s.name) : [],
  }
}

async function verify(ctx, applied) {
  const { db } = ctx
  const rows = await db.query('SELECT c.TABLE_NAME,c.COLUMN_NAME FROM information_schema.COLUMNS c ' +
    'JOIN information_schema.TABLES t ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME ' +
    "WHERE c.TABLE_SCHEMA=DATABASE() AND t.ENGINE='InnoDB'")
  const fields = new Set(rows.map(row => row.TABLE_NAME + '.' + row.COLUMN_NAME))
  const indexes = await db.query("SELECT TABLE_NAME,GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols " +
    "FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND NON_UNIQUE=0 " +
    "GROUP BY TABLE_NAME,INDEX_NAME HAVING COUNT(SUB_PART)=0 AND COUNT(COLUMN_NAME)=COUNT(*)")
  const uniqueKeys = new Set(indexes.map(row => row.TABLE_NAME + '.' + row.cols))
  const retired = devBindingEnabled(ctx.env || {}) && !fields.has('wx.id') && fields.has('wechat_dev_owner_guard.user_id')
  const check = ({ table, columns, unique }) => {
    for (const key of unique) {
      if (!uniqueKeys.has(table + '.' + key)) throw new Error('Missing unique key ' + table + '.' + key)
    }
    for (const column of columns) {
      if (!fields.has(table + '.' + column)) throw new Error('Missing InnoDB column ' + table + '.' + column)
    }
  }
  for (const { tables } of applied) {
    for (const spec of tables) {
      if (spec.table !== 'wx' || !retired) {
        check(spec)
        continue
      }
      const columns = ['user_id','open_hash','exact_open_hash','subject_hash','union_hash']
      check({ table: 'wechat_dev_owner_guard', columns, unique: columns })
      for (const table of ['wx_archive_pre_retire','wx_snapshot_pre_retire']) check({ ...spec, table })
    }
  }
  const names = new Set((await db.query('SELECT name FROM auth_item WHERE type=1')).map(row => row.name))
  for (const role of roles) if (!names.has(role)) throw new Error('Missing role ' + role)
  for (const pair of requiredLinks) {
    if (!await db.one('SELECT 1 FROM auth_item_child WHERE parent=? AND child=?', pair)) throw new Error('Incomplete baseline RBAC.')
  }
  if (await unsupportedRules(db, Object.values(routes))) throw new Error('Unsupported active RBAC rule.')
  if (applied.some(item => item.name === '002-experience-space')) {
    const permissions = Object.values(routes)
      .filter(route => route.startsWith('v1/experience-space/') && !/\/(options|runtime)$/.test(route))
      .map(route => '@restful/' + route)
    const grants = await db.query(`SELECT i.name FROM auth_item i JOIN auth_item_child c ON c.child=i.name
      WHERE c.parent='基础操作' AND i.type=2 AND i.name IN (?)`, [permissions])
    if (grants.length !== permissions.length) throw new Error('Incomplete experience space permissions.')
  }
  for (const kind of web) {
    if (!(await webMigration(ctx, kind, 'plan')).endsWith('=ALREADY_APPLIED')) throw new Error('Missing WebMCP migration ' + kind)
  }
  if (!await db.one("SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() " +
    "AND TABLE_NAME='device_sn' AND CONSTRAINT_NAME='fk_device_sn_user_retained' AND DELETE_RULE='SET NULL'")) {
    throw new Error('Missing device revocation protection.')
  }
}

async function apply(ctx, item, previous) {
  const { db } = ctx
  // Plain CREATE claims a new table. If another process wins the race or
  // DDL failed halfway, stop without dropping or adopting any object.
  for (const sql of item.ddl) await db.query(sql)
  if (item.seeds.length) {
    await db.transaction(async tx => {
      for (const sql of item.seeds) await tx.query(sql)
    })
  }
  if (!previous.length) {
    for (const kind of web) await webMigration(ctx, kind, 'up')
  }
  await verify(ctx, [...previous, item])
  await db.query('INSERT INTO migration (version,apply_time) VALUES (?,UNIX_TIMESTAMP())', [item.version])
}

export async function schemaCommand(ctx, command, args) {
  const target = ctx.env.MYSQL_DB || ctx.env.MYSQL_DATABASE
  const special = /^db\/(nickname|file-references|dev-rbac)\/(plan|verify|up)$/.exec(command)
  const mode = special?.[2]
  const write = ['db/init', 'db/upgrade'].includes(command) || mode === 'up'
  if (!target || !/^[a-zA-Z0-9_-]{1,64}$/.test(target) || /^(mysql|sys|information_schema|performance_schema)$/i.test(target)) {
    throw new Error('Set MYSQL_DB explicitly to a non-system database.')
  }
  const read = ['db/status', 'db/verify'].includes(command) || mode === 'plan' || mode === 'verify'
  const account = command === 'db/account-deletion/plan'
  const id = account && args.length === 1 ? /^--id=([1-9]\d{0,9})$/.exec(args[0])?.[1] : undefined
  if (account && (!id || +id > 2147483647)) throw new Error('Invalid account plan arguments. Use --id=<account>.')
  if (write ? args.length !== 1 || args[0] !== '--confirm=' + target : !account && (args.length || !read)) {
    throw new Error('Invalid database arguments. Writes require --confirm=<database>.')
  }
  const { db } = ctx
  if (special?.[1] === 'dev-rbac' && target !== 'bujiaban_development') {
    throw new Error('Development RBAC requires MYSQL_DB=bujiaban_development.')
  }
  if ((await db.one('SELECT DATABASE() AS name')).name !== target) throw new Error('Database selection mismatch.')
  if (special?.[1] === 'dev-rbac') return devRbacMigration(db, mode)
  if (account) return accountDeletionPlan(db, +id)
  if (special?.[1] === 'nickname') return nicknameMigration(db, mode)
  if (special?.[1] === 'file-references') return fileReferenceMigration(db, mode)
  const plan = await databasePlan()
  let info = await state(db, plan)
  if (command === 'db/status') return JSON.stringify(info)
  if (command === 'db/init') {
    if (info.status !== 'empty') throw new Error('Initialization requires an empty database.')
  } else if (info.status === 'current' || (command === 'db/upgrade' && info.status === 'pending')) {
    await verify(ctx, plan.slice(0, info.applied))
  } else {
    throw new Error('Database is ' + info.status + '. Check db/status and review before changing it.')
  }
  const before = info.applied
  if (write) {
    for (let i = before; i < plan.length; i++) await apply(ctx, plan[i], plan.slice(0, i))
  }
  info = await state(db, plan)
  if (info.status !== 'current') throw new Error('Database history changed during operation.')
  return JSON.stringify({ ...info, verified: true, installed: info.applied - before })
}
