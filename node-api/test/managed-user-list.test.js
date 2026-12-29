import test from 'node:test'
import assert from 'node:assert/strict'
import { users } from '../src/management/queries.js'

async function list(query, total = 47) {
  const calls = []
  const db = {
    async one(sql, values) {
      calls.push({ sql, values })
      return { n:String(total) }
    },
    async query(sql, values) {
      calls.push({ sql:sql.replace(/\s+/g, ' '), values })
      return []
    },
  }
  return { result:await users({ db, query }), calls }
}

test('all managed user sorts produce a stable ID order across pages', async () => {
  for (const order of ['asc', 'desc']) {
    const direction = order.toUpperCase()
    for (const sort of ['username', 'email', 'nickname', 'created_at', 'roles', 'id', 'unknown']) {
      const { calls, result } = await list({ sort, order, page:'2', pageSize:'17', status:'0', search:'ab_c%' })
      const { sql, values } = calls[1]
      if (sort === 'roles') {
        assert.ok(sql.includes('MAX(CASE a.item_name'))
        assert.ok(sql.endsWith(' ' + direction + ', u.id ' + direction + ' LIMIT ? OFFSET ?'))
      } else {
        const field = ['unknown', 'id'].includes(sort) ? 'u.id' : 'u.' + sort + ' ' + direction + ', u.id'
        assert.ok(sql.endsWith(' ORDER BY ' + field + ' ' + direction + ' LIMIT ? OFFSET ?'), sql)
      }
      assert.deepEqual(calls[0].values, ['%ab\\_c\\%%', '%ab\\_c\\%%', 0])
      assert.deepEqual(values, [...calls[0].values, 17, 17])
      assert.deepEqual(result, { data:[], pagination:{ page:2, pageSize:17, total:47, totalPages:3 } })
    }
  }
})

test('empty and out-of-range user pages preserve totals without sending invalid SQL offsets', async () => {
  for (const [page, total] of [['1', 0], ['2', 100], ['99999999999999999999', 101]]) {
    const { calls, result } = await list({ page, pageSize:'110' }, total)
    assert.equal(calls.length, 1)
    assert.deepEqual(result, { data:[], pagination:{ page:Number(page), pageSize:100, total, totalPages:Math.ceil(total / 100) } })
  }
})
