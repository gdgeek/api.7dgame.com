import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { retireWx } from '../src/console/retire-wx.js'
import { databasePlan } from '../src/console/schema.js'
import { connect } from '../src/database.js'
import { digest } from '../src/identity/common.js'

const development = 'bujiaban_development'
const expected = '5:4:1'
const official = 'Fixture-Official-OpenID-2022'
const union = 'Fixture-UnionID-Development'
const mini = 'Fixture-Mini-OpenID-Trial'

// Reproduce the deployment name only inside a fresh, loopback-only MySQL.
// No caller-supplied database endpoints and no pulls or persistent volumes.
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'xrugc-retire-wx-'))
  const env = {
    MYSQL_HOST: '127.0.0.1', MYSQL_DB: development, MYSQL_USERNAME: 'fixture',
    MYSQL_PASSWORD: randomBytes(24).toString('hex'), MYSQL_SERVER_PUBLIC_KEY: join(directory, 'mysql.pem'),
    WECHAT_MINI_VERSION: 'trial', WECHAT_MINI_APP_ID: 'wx0000000000000001',
  }
  const docker = (...args) => execFileSync('docker', args, {
    encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MYSQL_PASSWORD: env.MYSQL_PASSWORD, MYSQL_DATABASE: development, MYSQL_USER: env.MYSQL_USERNAME },
  }).trim()
  let container, service
  t.after(async () => {
    try {
      await service?.close()
    } finally {
      try {
        if (container) docker('stop', '--timeout', '3', container)
      } finally { await rm(directory, { recursive: true, force: true }) }
    }
  })
  container = docker('run', '-d', '--pull=never', '--rm', '-p', '127.0.0.1::3306', '--cpus=1', '--memory=512m',
    '--tmpfs', '/var/lib/mysql', '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes', '-e', 'MYSQL_DATABASE', '-e', 'MYSQL_USER',
    '-e', 'MYSQL_PASSWORD', 'mysql:8.4', '--performance-schema=OFF', '--innodb-buffer-pool-size=32M', '--skip-log-bin')
  env.MYSQL_PORT = docker('port', container, '3306/tcp').split(':').at(-1)
  for (let i = 0; ; i++) {
    try {
      docker('exec', container, 'mysqladmin', '--protocol=tcp', 'ping')
      await writeFile(env.MYSQL_SERVER_PUBLIC_KEY, docker('exec', container, 'cat', '/var/lib/mysql/public_key.pem') + '\n')
      break
    } catch {
      if (i >= 70) throw new Error('Fixture database did not start')
      await wait(800)
    }
  }
  service = connect(env)
  const { db } = service
  for (const { ddl } of await databasePlan()) {
    for (const sql of ddl) if (/^CREATE TABLE `(user|wechat|wx)` /.test(sql)) await db.query(sql)
  }
  await db.query(await readFile(new URL('../db/optional-mini-dev-binding.sql', import.meta.url), 'utf8'))
  await db.query('INSERT INTO user(id,status,wx_openid) VALUES(41,10,?),(42,10,NULL)', [official])
  await db.query('INSERT INTO wechat(user_id,openid,unionid) VALUES(42,?,?)', [official, union])
  for (let id = 1; id <= 5; id++) {
    await db.query('INSERT INTO wx(id,wx_openid,user_id,token,created_at) VALUES(?,?,?,?,?)',
      [id, official, id === 5 ? null : 41, 'fixture-ticket-' + id, '2022-06-01 10:00:0' + id])
  }
  return { db, env }
}

test('trial wx retirement preserves the confirmed mini owner and the legacy rows in disposable MySQL 8.4', {
  skip: process.env.XRUGC_MINI_DOCKER_TEST !== '1', timeout: 180000,
}, async t => {
  const { db, env } = await fixture(t)
  const guard = {
    user_id: 41, open_hash: digest(official.toLowerCase()), exact_open_hash: digest(official),
    subject_hash: digest(JSON.stringify([env.WECHAT_MINI_APP_ID, mini])), union_hash: digest(union.toLowerCase()),
  }
  const run = mode => retireWx(db, env, mode, expected)
  const names = async () => (await db.query(
    'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME'
  )).map(row => row.name)
  const rows = () => db.query('SELECT * FROM wx ORDER BY id')
  const profiles = async () => ({
    users: await db.query('SELECT * FROM user ORDER BY id'),
    wechat: await db.query('SELECT * FROM wechat ORDER BY id'),
    grants: await db.query('SELECT * FROM wechat_mini_dev_binding ORDER BY user_id'),
  })
  const original = await rows(), initialTables = await names()
  const unchanged = async () => {
    assert.deepEqual(await names(), initialTables)
    assert.deepEqual(await rows(), original)
  }

  await t.test('missing mini grant or mismatched UnionID cannot create retirement tables', async () => {
    await assert.rejects(run('prepare'))
    await unchanged()
    await db.query('INSERT INTO wechat_mini_dev_binding(user_id,subject_hash,union_hash) VALUES(41,?,?)',
      [guard.subject_hash, digest('different-union')])
    await assert.rejects(run('prepare'))
    await unchanged()
    await db.query('UPDATE wechat_mini_dev_binding SET union_hash=? WHERE user_id=41', [guard.union_hash])
  })
  const before = await profiles()

  await t.test('requires trial, the actual development database and the full explicit counts', async () => {
    for (const invalid of [{ WECHAT_MINI_VERSION: 'release' }, { MYSQL_DB: 'other_fixture' }]) {
      await assert.rejects(retireWx(db, { ...env, ...invalid }, 'prepare', expected))
    }
    const other = connect({ ...env, MYSQL_DB: 'information_schema' })
    try {
      assert.equal((await other.db.one('SELECT DATABASE() AS db')).db, 'information_schema')
      await assert.rejects(retireWx(other.db, env, 'prepare', expected))
    } finally { await other.close() }
    for (const mode of ['archive', 'restore', 'unknown']) await assert.rejects(run(mode))
    for (const counts of [undefined, '5', '6:4:1', '5:3:1', '5:4:2']) {
      await assert.rejects(retireWx(db, env, 'prepare', counts))
    }
    await unchanged()
    assert.deepEqual(await profiles(), before)
  })

  await t.test('case-only differences, inactive owners and a recent scan all stop preparation', async () => {
    for (const [change, undo] of [
      ['UPDATE user SET wx_openid=LOWER(wx_openid) WHERE id=41', ['UPDATE user SET wx_openid=? WHERE id=41', [official]]],
      ['UPDATE wx SET wx_openid=LOWER(wx_openid) WHERE id=1', ['UPDATE wx SET wx_openid=? WHERE id=1', [official]]],
      ['UPDATE user SET status=0 WHERE id=41', ['UPDATE user SET status=10 WHERE id=41']],
      ['UPDATE wx SET created_at=NOW() WHERE id=5', ['UPDATE wx SET created_at=? WHERE id=5', [original[4].created_at]]],
    ]) {
      await db.query(change)
      try { await assert.rejects(run('prepare')) } finally { await db.query(...undo) }
      await unchanged()
    }
    assert.deepEqual(await profiles(), before)
  })

  await t.test('preview is read-only and contains counts without identifiers or tickets', async () => {
    const result = await retireWx(db, env, 'preview')
    assert.deepEqual([result.state, result.total, result.owned, result.users, result.changed], ['legacy', 5, 4, 1, false])
    for (const secret of [official, union, 'fixture-ticket-', guard.subject_hash, guard.union_hash]) {
      assert.ok(!JSON.stringify(result).includes(secret))
    }
    await unchanged()
  })

  const evidence = async () => {
    const columns = await db.query('SHOW COLUMNS FROM wechat_dev_owner_guard')
    assert.deepEqual(columns.map(row => row.Field), Object.keys(guard))
    assert.deepEqual(columns.map(row => row.Key), ['PRI', 'UNI', 'UNI', 'UNI', 'UNI'])
    assert.deepEqual(await db.query(
      'SELECT user_id,open_hash,exact_open_hash,subject_hash,union_hash FROM wechat_dev_owner_guard'
    ), [guard])
    assert.deepEqual(await profiles(), before)
  }
  const snapshot = async () => {
    assert.deepEqual(await db.query('SELECT * FROM wx_snapshot_pre_retire ORDER BY id'), original)
    const foreignKeys = await db.query('SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS ' +
      "WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='wx_snapshot_pre_retire'")
    assert.deepEqual(foreignKeys, [])
  }

  await t.test('prepare collapses repeated owned scans to one guard and retains all original rows', async () => {
    const result = await run('prepare')
    assert.equal(result.state, 'prepared')
    assert.equal(result.guard, 1)
    assert.equal(result.changed, true)
    assert.equal((await run('prepare')).changed, false)
    assert.equal((await run('verify')).state, 'prepared')
    assert.deepEqual(await rows(), original)
    await evidence()
    assert.ok(!(await names()).includes('wx_snapshot_pre_retire'))
  })

  await t.test('a changed subject or existing snapshot blocks archive even if the counts are unchanged', async () => {
    await assert.rejects(retireWx(db, env, 'archive', '5:4:2'))
    await db.query('UPDATE wechat_mini_dev_binding SET subject_hash=? WHERE user_id=41', [digest('different-mini')])
    try { await assert.rejects(run('archive')) } finally {
      await db.query('UPDATE wechat_mini_dev_binding SET subject_hash=? WHERE user_id=41', [guard.subject_hash])
    }
    await db.query('CREATE TABLE wx_snapshot_pre_retire LIKE wx')
    try {
      await assert.rejects(run('archive'))
      assert.deepEqual(await db.query('SELECT * FROM wx_snapshot_pre_retire'), [])
    } finally { await db.query('DROP TABLE wx_snapshot_pre_retire') }
    assert.deepEqual(await rows(), original)
    await evidence()
  })

  await t.test('archive is reversible and leaves the authoritative data untouched', async () => {
    const result = await run('archive')
    assert.equal(result.state, 'archived')
    assert.equal(result.guard, 1)
    assert.equal(result.changed, true)
    assert.equal((await run('verify')).state, 'archived')
    assert.equal((await run('archive')).changed, false)
    assert.deepEqual((await names()).filter(name => name.startsWith('wx')), ['wx_archive_pre_retire', 'wx_snapshot_pre_retire'])
    assert.deepEqual(await db.query('SELECT * FROM wx_archive_pre_retire ORDER BY id'), original)
    await snapshot()
    await evidence()
  })

  await t.test('a ticket change after archival prevents verification and rollback', async () => {
    await db.query("UPDATE wx_archive_pre_retire SET token='fixture-changed' WHERE id=1")
    try {
      await assert.rejects(run('verify'))
      await assert.rejects(run('restore'))
      assert.ok(!(await names()).includes('wx'))
      await snapshot()
    } finally {
      await db.query('UPDATE wx_archive_pre_retire SET token=? WHERE id=1', [original[0].token])
    }
  })

  await t.test('restore refuses name collisions and deactivates the guard without losing the snapshot', async () => {
    await db.query('CREATE TABLE wx LIKE wx_archive_pre_retire')
    try { await assert.rejects(run('restore')) } finally { await db.query('DROP TABLE wx') }
    await assert.rejects(retireWx(db, env, 'restore', '4:4:1'))
    const result = await run('restore')
    assert.equal(result.state, 'restored')
    assert.equal(result.guard, 0)
    assert.equal(result.changed, true)
    assert.equal((await run('restore')).changed, false)
    await assert.rejects(run('archive'))
    const tables = await names()
    assert.ok(!tables.includes('wechat_dev_owner_guard'))
    assert.ok(tables.includes('wechat_dev_owner_guard_rollback'))
    assert.ok(!tables.includes('wx_archive_pre_retire'))
    assert.deepEqual(await rows(), original)
    assert.deepEqual(await profiles(), before)
    await snapshot()
    await db.query('INSERT INTO wx(wx_openid,user_id) VALUES(?,41)', [official])
    assert.equal((await rows()).length, 6)
  })
})
