import test from 'node:test'
import assert from 'node:assert/strict'
import { runConsole } from '../src/console/index.js'

const confirm = '--confirm=fixture'
function fixture(overrides = {}) {
  const seen = []
  const column = {
    engine:'InnoDB', definition:'varchar(255)', nullable:'YES', defaultValue:null,
    extra:'', comment:'', indexed:0, constrained:0, charset:'utf8mb3', collation:'utf8mb3_unicode_ci',
    ...overrides,
  }
  const db = {
    async one(sql) {
      if (sql === 'SELECT DATABASE() AS name') return { name:'fixture' }
      assert.match(sql, /information_schema\.COLUMNS/)
      return column
    },
    async query(sql) {
      seen.push(sql)
      column.charset = 'utf8mb4'
      column.collation = 'utf8mb4_unicode_ci'
    },
  }
  return { seen, run: (mode, ...args) => runConsole({ db, env:{ MYSQL_DB:'fixture' } }, ['db/nickname/' + mode, ...args]) }
}

test('nickname planning and verification never apply DDL, a confirmed upgrade runs once', async () => {
  const { seen, run } = fixture()
  assert.equal(JSON.parse(await run('plan')).status, 'pending')
  await assert.rejects(run('verify'), /utf8mb4/)
  assert.deepEqual(seen, [])
  assert.equal(JSON.parse(await run('up', confirm)).changed, true)
  assert.equal(JSON.parse(await run('up', confirm)).changed, false)
  assert.equal(JSON.parse(await run('verify')).status, 'current')
  assert.equal(seen.length, 1)
  assert.match(seen[0], /ALTER TABLE `user` MODIFY COLUMN `nickname` VARCHAR\(255\) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL$/)
})

test('nickname upgrade refuses nonstandard source columns and mismatched targets', async () => {
  for (const column of [
    { engine:'MyISAM' }, { definition:'varchar(128)' }, { nullable:'NO' }, { defaultValue:'' },
    { extra:'INVISIBLE' }, { comment:'custom' }, { indexed:1 }, { constrained:1 },
    { charset:'latin1' }, { collation:'utf8mb3_bin' },
  ]) {
    const { seen, run } = fixture(column)
    await assert.rejects(run('up', confirm), /unsupported/i)
    assert.deepEqual(seen, [])
  }
  const db = { one:async () => ({ name:'wrong' }) }
  await assert.rejects(runConsole({ db, env:{ MYSQL_DB:'fixture' } }, ['db/nickname/up', confirm]), /selection mismatch/)
})

test('an existing utf8mb4 installation retains its collation and indexes', async () => {
  const { seen, run } = fixture({ charset:'utf8mb4', collation:'utf8mb4_0900_ai_ci', indexed:1 })
  assert.equal(JSON.parse(await run('up', confirm)).changed, false)
  assert.deepEqual(seen, [])
})
