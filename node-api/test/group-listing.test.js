import test from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/education.js'
import { validateBindings } from '../src/database.js'

const groups = [{ id:1, user_id:7 }, { id:2, user_id:8 }, { id:3, user_id:8 }]

function fixture(query) {
  const calls = []
  const db = {
    transaction:async work => work(db),
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.includes('COUNT(*)')) return [{ n:groups.length }]
      if (sql.startsWith('SELECT * FROM `group`')) return groups
      if (sql.includes('FROM group_user')) return [{ id:1, group_id:2, user_id:7 }, { id:2, group_id:2, user_id:7 }]
      if (sql.includes('FROM group_verse')) return [11, 6, 11].map((verse_id, i) => ({ id:i+1, verse_id, group_id:1 }))
      if (sql.includes('FROM verse v JOIN group_verse')) {
        assert.deepEqual(args, [[1,2,3]])
        return [11, 6, 11].map(id => ({ linked_group:1, id, author_id:7, name:'v' + id }))
      }
      if (sql.includes('FROM verse_code')) {
        assert.deepEqual(args, [[11, 6]])
        return []
      }
      assert.fail('Unexpected statement ' + sql)
    },
  }
  const ctx = { query, db, user:{ id:7, roles:['user'] }, params:{ id:1 }, paginate:() => ({ limit:20, offset:0 }) }
  return { calls, load:() => routes['v1/group/index'](ctx) }
}

test('group projections retain duplicate links and avoid repeating membership and verse queries', async () => {
  const { calls, load } = fixture({ fields:'id', expand:'joined,groupUsers,groupVerses,verses' })
  const [owner, member, stranger] = await load()
  assert.deepEqual(owner.verses.map(row => row.id), [11,6,11])
  assert.deepEqual(owner.groupVerses.map(row => row.verse_id), [11,6,11])
  assert.ok(owner.verses.every(row => row.editable && row.viewable && row.serverRevision))
  assert.equal(owner.joined, true)
  assert.equal(member.joined, true)
  assert.equal(member.groupUsers.length, 2)
  assert.deepEqual(stranger, { id:3, joined:false, groupUsers:[], groupVerses:[], verses:[] })
  assert.equal(calls.length, 6)
})

test('membership alone does not expose other group users', async () => {
  const { calls, load } = fixture({ fields:'id', expand:'joined' })
  assert.deepEqual(await load(), [{ id:1, joined:true }, { id:2, joined:true }, { id:3, joined:false }])
  assert.equal(calls.length, 3)
  assert.match(calls[2].sql, /user_id=\?/)
  assert.deepEqual(calls[2].args, [[2,3],7])
})

test('every paged education query orders ties by primary key', async () => {
  for (const [route, sort, expected] of [
    ['group/index','-name','name DESC, id DESC'],
    ['group-verse/index','group_id','group_id ASC, id ASC'],
    ['group/get-verses','name','name ASC, id ASC'],
    ['edu-school/principal','-name','name DESC, id DESC'],
    ['edu-class/index',undefined,'created_at DESC, id DESC'],
    ['edu-teacher/index','-class_id','class_id DESC, id DESC'],
    ['edu-student/index','id','id ASC'],
  ]) {
    let statement
    const db = {
      transaction:async work => work(db), one:async () => ({ id:1, n:10 }),
      query:async sql => { statement = sql; return [] },
    }
    await routes['v1/' + route]({ db, query:{ sort }, params:{ id:1 }, user:{ id:7 }, paginate:() => ({ limit:7, offset:0 }) })
    assert.ok(statement.endsWith(' ORDER BY ' + expected + ' LIMIT ? OFFSET ?'), statement)
  }
})
