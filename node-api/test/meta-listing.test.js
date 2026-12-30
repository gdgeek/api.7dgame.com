import test from 'node:test'
import assert from 'node:assert/strict'
import { serializePage } from '../src/scenes/models.js'
import { crudRoutes } from '../src/assets/crud.js'
import { validateBindings } from '../src/database.js'

function fixture(query, links = [[5, 11], [5, 7], [5, 11], [6, 7], [6, 90]]) {
  const rows = [5, 6, 9].map(id => ({ id, author_id: 1, title: 'title' + id, prefab: 1 }))
  const calls = []
  const db = {
    transaction:read => read(db),
    async one(sql, args) { return (await this.query(sql, args))[0] },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.startsWith('SELECT COUNT')) return [{ total: rows.length }]
      if (sql.includes('FROM meta WHERE')) return rows
      if (sql.includes('FROM meta_resource')) {
        assert.deepEqual(args, [[5, 6, 9]])
        assert.match(sql, /ORDER BY meta_id,\s*id/)
        return links.map(([meta_id, resource_id]) => ({ meta_id, resource_id }))
      }
      if (sql.includes('FROM verse_meta')) {
        assert.deepEqual(args, [[5, 6, 9]])
        assert.match(sql, /ORDER BY meta_id,\s*id/)
        return [1, 2].map(id => ({ id, meta_id: 5, verse_id: 4 }))
      }
      if (sql.includes('FROM resource WHERE')) {
        assert.ok(args[0].length <= 200)
        return args[0].slice().reverse().filter(id => id !== 90).map(id =>
          ({ id, author_id: 1, file_id: 3, type: 'video', image_id: null, uuid: null }))
      }
      if (sql.includes('FROM resource_subtitle')) return [{ media_resource_id: 11 }]
      if (sql.includes('FROM file WHERE')) return [{ id: 3, url: 'https://[ip]/test' }]
      if (sql.includes('FROM user WHERE')) return [{ id: 1, username: 'author', nickname: 'Name' }]
      if (sql.includes('FROM auth_assignment')) return [{ user_id: 1, name: 'admin' }]
      if (sql.includes('FROM meta_code')) return [{ meta_id: 5, code_id: 2, js: null, lua: null }]
      if (sql.includes('FROM code WHERE')) return [{ id: 2, js: 'original' }]
      assert.fail('Unexpected statement ' + sql)
    }
  }
  const ctx = {
    route: 'v1/prefab/index', query, db, user: { id: 1 }, req: { headers: { host: '127.0.0.2' } },
    env: { ENABLE_DEV_SUBTITLE_RESOURCES: '1' }, paginate: () => ({ limit: 50, offset: 0 })
  }
  return { calls, meta: () => serializePage(ctx, 'meta', rows), prefab: () => crudRoutes[ctx.route](ctx) }
}

test('meta and prefab pages retain repeated links, empty relations and nested projections', async () => {
  const video = id => ({ id, file: { url: 'https://127.0.0.2/test' }, author: { roles: ['admin'] }, hasSubtitle: id === 11 })
  for (const method of ['meta', 'prefab']) {
    const subject = fixture({
      fields: 'id,resources.id,resources.file.url,resources.author.roles,resources.hasSubtitle,verseMetas.verse_id',
      expand: 'resources.author,verseMetas'
    })
    assert.deepEqual(await subject[method](), [
      { id: 5, resources: [video(11), video(7), video(11)], verseMetas: [{ verse_id: 4 }, { verse_id: 4 }] },
      { id: 6, resources: [video(7)], verseMetas: [] },
      { id: 9, resources: [], verseMetas: [] }
    ])
    assert.equal(subject.calls.length, method === 'prefab' ? 9 : 7)
    assert.deepEqual(subject.calls.find(x => x.sql.includes('FROM resource WHERE')).args, [[11, 7, 90]])
  }
})

test('field selection skips hidden collections and loads legacy scripts just once', async () => {
  const subject = fixture({ fields: 'id,metaCode.js', expand: 'metaCode,resources.author' })
  assert.deepEqual(await subject.prefab(), [
    { id: 5, metaCode: { js: 'original' } }, { id: 6, metaCode: null }, { id: 9, metaCode: null }
  ])
  assert.equal(subject.calls.length, 4)
})

test('resource reads scale with distinct IDs and omit subtitles and files for an ID projection', async () => {
  const links = Array.from({ length: 401 }, (_, i) => [5, i + 100])
  const subject = fixture({ fields: 'id,resources.id' }, [...links, ...links])
  const rows = await subject.meta()
  assert.equal(subject.calls.length, 4)
  assert.deepEqual(subject.calls.slice(1).map(call => call.args[0].length), [200, 200, 1])
  assert.deepEqual(rows[0].resources.map(row => row.id), [...links, ...links].map(([, id]) => id))
  const empty = fixture({ fields: 'resources.id' }, [])
  assert.deepEqual(await empty.meta(), [{ resources: [] }, { resources: [] }, { resources: [] }])
  assert.equal(empty.calls.length, 1)
})

test('a single prefab reuses the detail join and preserves the original author projection', async () => {
  const calls = []
  const db = {
    async query(sql, args) {
      calls.push(sql)
      if (sql.startsWith('SELECT r.*')) {
        assert.deepEqual(args, [5])
        return [{ id: 14 }, { id: 11 }, { id: 14 }]
      }
      if (sql.includes('FROM user WHERE')) return [{ id: 7, username: 'user', nickname: 'Name' }]
      if (sql.includes('FROM auth_assignment')) return []
      assert.fail('Unexpected statement ' + sql)
    }
  }
  const query = { fields: 'id,resources.id', expand: 'author' }
  const [row] = await serializePage({ db, query }, 'meta', [{ id: 5, author_id: 7, prefab: 1 }], { detail:true })
  assert.deepEqual(row.resources, [{ id: 14 }, { id: 11 }, { id: 14 }])
  assert.deepEqual(Object.keys(row.author), ['nickname', 'username', 'roles'])
  assert.equal(calls.length, 3)
})
