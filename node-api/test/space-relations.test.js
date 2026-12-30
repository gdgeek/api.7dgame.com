import test from 'node:test'
import assert from 'node:assert/strict'
import { serializePage } from '../src/scenes/models.js'
import { space } from '../src/assets/models.js'
import { crudRoutes } from '../src/assets/crud.js'
import { validateBindings } from '../src/database.js'

const spaces = [{ id:1, user_id:7, mesh_id:1 }, { id:2, user_id:7, mesh_id:1 }]
const verses = [{ id:22, author_id:7 }, { id:10, author_id:9 }, { id:18, author_id:9 }]

function fixture(query) {
  const calls = []
  const db = {
    async one(sql, args) { return (await this.query(sql, args))[0] },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('SELECT COUNT')) return [{ total:spaces.length }]
      if (sql.includes('FROM space WHERE')) return spaces
      if (sql.includes('FROM verse v JOIN verse_space')) {
        assert.deepEqual(args, [[1,2]])
        return verses.slice(0, 2).map(v => ({ ...v, linked_space:1 }))
      }
      if (sql.includes('FROM space s JOIN verse_space')) {
        return verses.slice(0, 2).map(v => ({ ...spaces[0], linked_verse:v.id }))
      }
      if (sql.includes('FROM group_verse')) return [{ verse_id:10 }]
      if (sql.includes('FROM user WHERE')) return [{ id:7, nickname:'Name', username:'owner' }]
      if (sql.includes('FROM auth_assignment')) return [{ user_id:7, name:'user' }]
      if (sql.includes('FROM file WHERE')) return [{ id:1, url:'https://[ip]/mesh' }]
      assert.fail('Unexpected query ' + sql)
    },
  }
  const ctx = {
    query, db, user:{ id:7, roles:['user'] }, req:{ headers:{ host:'127.0.0.1:8000' } },
    paginate:() => ({ limit:50, offset:0 }),
  }
  return { ctx, calls }
}

test('space lists load verses once and retain membership flags, order and empty lists', async () => {
  const { ctx, calls } = fixture({
    fields:'id,verses.id,verses.editable,verses.viewable,verses.author.roles',
    expand:'verses.author',
  })
  const result = await crudRoutes['v1/space/index']({ ...ctx, db:{ transaction:read => read(ctx.db) } })
  assert.deepEqual(result, [
    { id:1, verses:[
      { id:22, editable:true, viewable:true, author:{ roles:['user'] } },
      { id:10, editable:true, viewable:true, author:null },
    ] },
    { id:2, verses:[] },
  ])
  assert.equal(calls.length, 6)
  assert.ok(calls.every(({ sql }) => !sql.includes('FROM verse WHERE')))
})

test('a page of verses shares projected spaces without exposing link metadata', async () => {
  const { ctx, calls } = fixture({
    fields:'id,space.id,space.mesh.url,space.user.roles', expand:'space.mesh,space.user',
  })
  const room = { id:1, mesh:{ url:'https://127.0.0.1/mesh' }, user:{ roles:['user'] } }
  const result = await serializePage(ctx, 'verse', verses)
  assert.deepEqual(result, [{ id:22, space:room }, { id:10, space:room }, { id:18, space:null }])
  assert.deepEqual(calls[0].args, [[22,10,18]])
  assert.equal(calls.length, 4)
})

test('expanding hundreds of verses from one space bounds script reads and preserves link order', async () => {
  const rows = Array.from({ length:501 }, (_, i) => ({ id:501 - i, linked_space:1, author_id:7 }))
  const batches = []
  const db = {
    async query(sql, args) {
      validateBindings(sql, args)
      if (sql.includes('FROM verse v JOIN verse_space')) {
        assert.deepEqual(args, [[1]])
        assert.match(sql, /ORDER BY s.space_id,\s*s.id/)
        return rows
      }
      assert.match(sql, /FROM verse_code WHERE verse_id IN/)
      batches.push(args[0].length)
      return args[0].map(id => ({ verse_id:id, js:'code' + id }))
    },
    async one() { assert.fail('Do not schedule one script read per verse') },
  }
  const query = { fields:'id,verses.id,verses.js', expand:'verses.js' }
  const result = await space({ db, user:{ id:7 } }, spaces[0], query)
  assert.deepEqual(result.verses, rows.map(({ id }) => ({ id, js:'code' + id })))
  assert.deepEqual(batches, [100,100,100,100,100,1])
})
