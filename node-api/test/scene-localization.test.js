import { test } from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { localization } from '../src/scenes/localization.js'

function fixture({ owned = [], linked = [], shared = [], other = [], missing = [] } = {}) {
  const statements = [], inserts = []
  const query = async (sql, args) => {
    statements.push(sql)
    if (sql.includes('FROM space WHERE')) return [{ id:8 }]
    if (sql.includes('FROM verse WHERE')) {
      return args[0].filter(id => !missing.includes(id)).sort((a,b) => a-b)
        .map(id => ({ id, author_id:owned.includes(id) ? 1 : 2 }))
    }
    if (sql.includes('group_user')) {
      return shared.filter(id => [args[1]].flat().includes(id)).map(verse_id => ({ verse_id }))
    }
    if (sql.includes('FROM verse_space')) {
      return [args[0]].flat().filter(id => linked.includes(id) || other.includes(id))
        .map(verse_id => ({ verse_id, space_id:other.includes(verse_id) ? 7 : 8 }))
    }
    assert.match(sql, /^INSERT INTO verse_space/)
    assert.equal(sql.match(/\?/g).length, args.length)
    inserts.push(args)
    return { affectedRows:args.length / 2 }
  }
  const tx = { query, one:async (...args) => (await query(...args))[0] }
  const db = { transaction:fn => fn(tx) }
  const bind = verseIds => localization({
    db, body:{ spaceId:8, verseIds }, user:{ id:1 }, error,
  }, 'create-bindings')
  return { bind, statements, inserts }
}

test('validate all scene IDs and all edit rights before reporting a binding conflict', async () => {
  for (const input of [[1,2], [2,1]]) {
    const denied = fixture({ owned:[1], other:[1] })
    await assert.rejects(denied.bind(input), { status:403, message:'You do not have permission to bind this verse.' })
    assert.ok(!denied.statements.some(sql => sql.includes('verse_space')))
    const absent = fixture({ missing:[2], other:[1] })
    await assert.rejects(absent.bind(input), { status:400, message:'Verse not found.' })
    const conflict = fixture({ owned:[1], shared:[2], other:[1] })
    await assert.rejects(conflict.bind(input), { status:409, message:'Verse is already bound to another space.' })
    assert.deepEqual(conflict.inserts, [])
  }
})

test('bind in bounded batches while preserving the original request order and existing links', async () => {
  const shared = Array.from({ length:401 }, (_, i) => i+2)
  const { bind, statements, inserts } = fixture({ owned:[1], shared, linked:[3] })
  const ids = [1, ...shared].reverse()
  const result = await bind([...ids, '2', 1])
  assert.deepEqual(result, { code:0, message:'ok', data:{ spaceId:8, verseIds:ids } })
  assert.deepEqual(inserts.map(args => args.length), [400,400,2])
  assert.deepEqual(inserts.flat(), [...ids].reverse().filter(id => id !== 3).flatMap(id => [id,8]))
  const groups = statements.filter(sql => sql.includes('group_user'))
  assert.equal(groups.length, 1)
  assert.match(groups[0], /LOCK IN SHARE MODE$/)
  const links = statements.filter(sql => sql.includes('FROM verse_space'))
  assert.equal(links.length, 1)
  assert.match(links[0], /FOR UPDATE$/)
})

test('a retry by the owner does not read group permissions or replace a link', async () => {
  const { bind, statements, inserts } = fixture({ owned:[1,2], linked:[1,2] })
  const result = await bind(' 2,1,2 ')
  assert.deepEqual(result.data.verseIds, [2,1])
  assert.ok(!statements.some(sql => sql.includes('group_user')))
  assert.deepEqual(inserts, [])
})
