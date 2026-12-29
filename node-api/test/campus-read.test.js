import assert from 'node:assert/strict'
import { test } from 'node:test'
import { campusRoutes } from '../src/assets/campus.js'
import { validateBindings } from '../src/database.js'

const list = campusRoutes['v1/plugin-campus/users']
const preview = campusRoutes['v1/plugin-campus/clear-content-preview']
const empty = { verse_count: 0, resource_count: 0, meta_count: 0 }
const amounts = { ...empty, verse_count: 2, meta_count: 4 }
const org = { id: 8, title: 'A', name: 'First' }
const other = { id: 9, title: 'B', name: 'Second' }

function fixture(size = 4) {
  const users = Array.from({ length: size }, (_, i) => ({ id: i + 1, username: 'student' + i }))
  const calls = []
  const db = {
    async one(sql, args) {
      validateBindings(sql, args)
      if (sql === 'SELECT 1 FROM organization WHERE id=?') return {}
      throw new Error('Unexpected single-row query ' + sql)
    },
    async query(sql, args) {
      validateBindings(sql, args)
      if (sql.startsWith('SELECT DISTINCT')) return users
      if (sql.includes('FROM auth_assignment')) return users.map(({ id }) => ({ user_id: String(id), name: id === 1 ? 'manager' : 'user' }))
      calls.push(args)
      const [ids] = args
      if (sql.includes('FROM organization o')) {
        assert.match(sql, /ORDER BY u.user_id,o.title,o.id/)
        return [{ user_id: 3, ...org }, { user_id: 3, ...other }, { user_id: 4, ...other }]
      }
      assert.match(sql, /FROM verse .*UNION ALL .*FROM resource .*UNION ALL .*FROM meta /)
      assert.deepEqual(args, [ids, ids, ids])
      return ids.includes(3) ? [
        { author_id: '3', metric: 'meta_count', amount: 4 },
        { author_id: '3', metric: 'verse_count', amount: 2 }
      ] : []
    }
  }
  return { db, user: { id: 1000, roles: ['root'] }, query: { organization_id: 8 }, body: { organization_id: 8 }, calls,
    status(code) { this.code = code } }
}

test('campus page batches only the displayed accounts and keeps organizations and zero counts separate', async () => {
  const ctx = fixture()
  Object.assign(ctx.query, { page: 2, pageSize: 2 })
  const { data, pagination } = await list(ctx)
  assert.deepEqual(pagination, { total: 4, page: 2, pageSize: 2 })
  assert.deepEqual(ctx.calls, [[[3, 4]], [[3, 4], [3, 4], [3, 4]]])
  assert.deepEqual(data.map(({ id, organizations, content_counts }) => [id, organizations, content_counts]),
    [[3, [org, other], amounts], [4, [other], empty]])
  ctx.calls.length = 0
  ctx.query.page = 3
  assert.deepEqual((await list(ctx)).data, [])
  assert.deepEqual(ctx.calls, [])
})

test('preview counts authorized targets once in input order and excludes privileged and denied users', async () => {
  const ctx = fixture()
  ctx.body.user_ids = [4, 1, 3, 4]
  const { data } = await preview(ctx)
  assert.deepEqual(ctx.calls, [[[4, 3], [4, 3], [4, 3]]])
  assert.deepEqual(data.targets, [
    { user_id: 4, username: 'student3', ...empty },
    { user_id: 3, username: 'student2', ...amounts }
  ])
  assert.equal(data.user_count, 2)
  for (const key of Object.keys(amounts)) assert.equal(data[key], amounts[key])
  assert.deepEqual(data.skipped_targets.map(row => row.user_id), [1])
  ctx.calls.length = 0
  ctx.body.user_ids = [3, 999]
  assert.equal((await preview(ctx)).code, 2003)
  assert.equal(ctx.code, 403)
  assert.deepEqual(ctx.calls, [])
})

test('large previews bound each count query without losing targets across batches', async () => {
  const ctx = fixture(402)
  const { data } = await preview(ctx)
  const expected = Array.from({ length: 401 }, (_, i) => i + 2)
  assert.deepEqual(data.targets.map(row => row.user_id), expected)
  assert.deepEqual(ctx.calls.map(([ids]) => ids.length), [200, 200, 1])
  assert.deepEqual(ctx.calls.flatMap(([ids]) => ids), expected)
  assert.equal(data.user_count, 401)
  assert.equal(data.meta_count, 4)
})
