import test from 'node:test'
import assert from 'node:assert/strict'
import { users } from '../src/management/queries.js'

function snapshot(read, options) {
  assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
  return read(this)
}

test('management pages and details read the account and its relations on the same connection', async () => {
  for (const query of [{ page:1 }, { id:'7' }]) {
    let snapshots = 0
    const user = { id:7, username:'test', status:10, nickname:null, email:null }
    const calls = []
    const db = {
      transaction(read, options) {
        snapshots++
        return snapshot.call({
          async one(sql) { calls.push(sql); return query.id ? user : { n:1 } },
          async query(sql) {
            calls.push(sql)
            return sql.includes('FROM user u') ? [user] : []
          },
        }, read, options)
      },
    }
    const { data } = await users({ db, query })
    assert.equal((query.id ? data : data[0]).id, 7)
    assert.equal(snapshots, 1)
    assert.equal(calls.length, query.id ? 3 : 4)
    assert.ok(calls.some(sql => sql.includes('auth_assignment')))
    assert.ok(calls.some(sql => sql.includes('user_organization')))
  }
})

async function list(query, total = 47) {
  const calls = []
  const db = {
    transaction:snapshot,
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
        assert.match(sql, /JOIN auth_item .*type\s*=\s*1/)
        assert.match(sql, /a\.user_id\s*=\s*CAST\(u\.id AS CHAR CHARACTER SET ascii\)/)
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

test('a user page loads only public fields, roles and memberships in four queries', async () => {
  for (const count of [1, 20, 100]) {
    const ids = Array.from({ length:count }, (_, i) => count - i)
    const calls = []
    const db = {
      transaction:snapshot,
      async one(sql) { calls.push(sql); return { n:count } },
      async query(sql, values) {
        calls.push(sql)
        if (sql.includes('FROM user u')) {
          assert.doesNotMatch(sql, /u\.\*|password_hash|access_token/)
          return ids.map(id => ({
            id, username:'name' + id, nickname:null, email:null, status:10, created_at:100, updated_at:200,
          }))
        }
        if (sql.includes('FROM auth_assignment')) {
          assert.deepEqual(values, [ids])
          assert.match(sql, /a.user_id=CAST\(u.id AS CHAR CHARACTER SET ascii\)/)
          assert.match(sql, /i\.type\s*=\s*1/)
          return [{ user_id:1, item_name:'manager' }, { user_id:'1', item_name:'user' }]
        }
        assert.match(sql, /ORDER BY u\.user_id,\s*o\.title,\s*o\.id/)
        assert.deepEqual(values, [ids])
        return [{ user_id:count, id:2, name:'one', title:'A' }, { user_id:count, id:1, name:'two', title:'B' }]
      },
    }
    const { data } = await users({ db, query:{ pageSize:count } })
    assert.equal(calls.length, 4)
    assert.deepEqual(data.map(row => row.id), ids)
    assert.deepEqual(data[0].organizations, [{ id:2, name:'one', title:'A' }, { id:1, name:'two', title:'B' }])
    assert.deepEqual(data.at(-1).roles, ['manager', 'user'])
    assert.equal(data.at(-1).nickname, 'name1')
    if (count > 1) {
      assert.deepEqual(data.at(-1).organizations, [])
      assert.deepEqual(data[0].roles, [])
    }
  }
})

test('no related reads when users disappear after the count, and no partial response on failure', async () => {
  const ctx = { db:{ transaction:snapshot, one:async () => ({ n:1 }), query:async () => [] }, query:{} }
  assert.deepEqual(await users(ctx), { data:[], pagination:{ page:1, pageSize:20, total:1, totalPages:1 } })
  ctx.db.query = async sql => {
    if (sql.includes('FROM user u')) return [{ id:7, username:'one' }]
    if (sql.includes('FROM auth_assignment')) return []
    throw new Error('membership unavailable')
  }
  await assert.rejects(users(ctx), /membership unavailable/)
})

test('managed user search binds literal fragments for both count and page reads', async () => {
  for (const [search, pattern] of [
    ['student_1', '%student\\_1%'], ['50%', '%50\\%%'], ['room\\north', '%room\\\\north%'],
    [' a%b_c\\d ', '% a\\%b\\_c\\\\d %'], ["O'Reilly", "%O'Reilly%"], ['0', '%0%'],
  ]) {
    const { calls } = await list({ search })
    assert.deepEqual(calls[0].values, [pattern, pattern])
    assert.deepEqual(calls[1].values, [pattern, pattern, 20, 0])
  }
})
