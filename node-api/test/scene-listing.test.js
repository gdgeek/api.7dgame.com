import test from 'node:test'
import assert from 'node:assert/strict'
import { list } from '../src/scenes/listing.js'
import { serializePage } from '../src/scenes/models.js'

test('the page order ends with a unique ID while keeping the requested direction', async () => {
  for (const [type, scope, sort, order] of [
    ['verse','index','name','verse.`name` ASC, verse.id ASC'],
    ['verse','all','-created_at','verse.`created_at` DESC, verse.id DESC'],
    ['verse','all',undefined,'verse.id DESC'],
    ['meta','index','unknown,title','meta.`title` ASC, meta.id ASC'],
    ['tags','index','unknown','tags.id ASC'],
    ['tags','index','-name','tags.`name` DESC, tags.id DESC'],
    ['verse_space','index','space_id','verse_space.id DESC'],
  ]) {
    const statements = []
    const db = {
      async one() { return { total:30 } },
      async query(sql) { statements.push(sql); return [] },
    }
    await list({
      db, params:{}, user:{ id:7 }, query:sort ? { sort } : {},
      can:async () => true, paginate:() => ({ limit:10, offset:10 }),
    }, type, scope)
    assert.ok(statements[0].endsWith(' ORDER BY ' + order + ' LIMIT ? OFFSET ?'), statements[0])
  }
})

test('scene pages fetch only requested tag relations and preserve link multiplicity', async () => {
  const rows = Array.from({ length:100 }, (_, i) => ({ id:i+1, author_id:7 }))
  for (const expand of ['', 'tags', 'verseTags', 'tags,verseTags']) {
    const calls = []
    const db = {
      async query(sql, params) {
        calls.push(sql)
        assert.equal(sql.match(/\?/g).length, params.length)
        if (sql.includes('FROM tags')) {
          assert.ok(params.length <= 100)
          assert.match(sql, /<>\s*'public'/)
          return params.includes(51) ? [{ verse_id:51, id:3, name:'third', key:null }] : []
        }
        assert.deepEqual(params, [rows.map(row => row.id)])
        return [3,9,3].map(tags_id => ({ verse_id:51, tags_id }))
      },
    }
    const query = { fields:'id,tags.name,verseTags.tags_id', expand }
    const result = await serializePage({ db, user:{ id:7 }, query }, 'verse', rows)
    assert.equal(result.length, rows.length)
    const tags = expand.includes('tags'), links = expand.includes('verseTags')
    assert.equal(calls.length, (tags ? 2 : 0) + (links ? 1 : 0))
    assert.deepEqual(result[0], { id:1, ...(tags && { tags:[] }), ...(links && { verseTags:[] }) })
    assert.deepEqual(result[50], {
      id:51, ...(tags && { tags:[{ name:'third' }] }),
      ...(links && { verseTags:[{ tags_id:3 }, { tags_id:9 }, { tags_id:3 }] }),
    })
  }
})
