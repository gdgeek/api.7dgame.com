import test from 'node:test'
import assert from 'node:assert/strict'
import { list } from '../src/scenes/listing.js'
import { serializePage } from '../src/scenes/models.js'
import { error } from '../src/http.js'

test('scene reads check root before borrowing the snapshot connection', async () => {
  for (const scope of ['all', 'all-scene', 'by-property', 'by-property-scene']) {
    const events = []
    const db = {
      async transaction(read, options) {
        events.push('snapshot')
        assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
        return read({
          async one(sql) {
            if (sql.startsWith('SELECT id FROM property')) return { id:5 }
            if (sql.startsWith('SELECT COUNT')) return { total:1 }
            return { id:2, author_id:7 }
          },
          async query(sql) {
            assert.match(sql, /^SELECT verse\.\*/)
            return [{ id:2, author_id:7 }]
          },
        })
      },
    }
    const ctx = {
      db, error, user:{ id:7 }, params:{ id:2 }, query:{ fields:'id', propertyId:5 },
      can:async name => { events.push(name); return true },
      paginate:() => ({ limit:10, offset:0 }),
    }
    const result = await list(ctx, 'verse', scope)
    assert.deepEqual(result, scope.endsWith('-scene') ? { id:2 } : [{ id:2 }])
    assert.deepEqual(events, ['root', 'snapshot'])
    await assert.rejects(list({ ...ctx, can:async () => false }, 'verse', scope), { status:403 })
    assert.deepEqual(events, ['root', 'snapshot'])
  }
})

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
      transaction:read => read(db),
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

test('nested field selectors use the same owner, group, public and organization flags as plain fields', async () => {
  const rows = [7, 8, 9, 10, 11].map((author_id, i) => ({ id:i + 1, author_id }))
  const expected = [
    { id:1, editable:true, viewable:true },
    { id:2, editable:true, viewable:true },
    { id:3, editable:false, viewable:true },
    { id:4, editable:false, viewable:true },
    { id:5, editable:false, viewable:false },
  ]
  for (const fields of ['id,editable,viewable', 'id,editable.flag,viewable.x', 'id,viewable.x', 'id,editable.x', 'id']) {
    const calls = []
    const db = {
      async query(sql) {
        calls.push(sql)
        if (sql.includes('FROM group_verse')) return [{ verse_id:2 }]
        if (sql.includes('FROM verse WHERE')) return [{ id:3 }]
        if (sql.includes('FROM user_organization')) return [{ user_id:10 }]
        assert.fail('Unexpected query ' + sql)
      },
    }
    const ctx = { db, user:{ id:7, roles:['manager'] }, query:{ fields } }
    const result = await serializePage(ctx, 'verse', rows)
    const edit = fields.includes('editable'), view = fields.includes('viewable')
    assert.deepEqual(result, expected.map(({ id, editable, viewable }) => ({
      id, ...(edit && { editable }), ...(view && { viewable }),
    })), fields)
    assert.equal(calls.length, view ? 3 : edit ? 1 : 0)
  }
})

test('nested revision and wildcard selectors still read scripts only once per page', async () => {
  const rows = Array.from({ length:100 }, (_, i) => ({ id:i + 1, author_id:7 }))
  for (const fields of ['id,serverRevision', 'id,serverRevision.value', '*.path']) {
    let queries = 0
    const db = {
      async query(sql, values) {
        queries++
        assert.match(sql, /FROM verse_code WHERE verse_id IN/)
        assert.deepEqual(values, [rows.map(row => row.id)])
        return []
      },
      async one() { assert.fail('A projected revision should use the page cache') },
    }
    const result = await serializePage({ db, user:{ id:7 }, query:{ fields } }, 'verse', rows)
    assert.ok(result.every(row => row.serverRevision))
    assert.equal(queries, 1)
  }
})
