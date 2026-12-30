import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crudRoutes } from '../src/assets/crud.js'
import { error } from '../src/http.js'

function fixture(domain, rows, query, relations = {}) {
  const calls = []
  const reader = {
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args) {
      calls.push({ sql, args })
      if (sql.startsWith('SELECT COUNT')) return [{ total: rows.length }]
      if (sql.includes('LIMIT ? OFFSET ?')) return rows
      for (const [table, results] of Object.entries(relations)) {
        if (sql.includes('FROM ' + table + ' ')) return results
      }
      assert.fail('Unexpected statement ' + sql)
    }
  }
  const db = domain === 'prefab' ? { transaction:read => read(reader) } : reader
  const route = 'v1/' + domain + '/index'
  const list = () => crudRoutes[route]({
    db, route, query, user: { id: 5, status: 10 }, error, header() {},
    env: { DEPLOYMENT_MODE: 'local', LEGACY_RATE_LIMIT_STORAGE: 'yii-request' },
    req: { headers: { host: '127.0.0.2:8081' } },
    paginate: () => ({ limit: 50, offset: 0 })
  })
  return { list, calls }
}

test('asset paging keeps valid multi-column priorities and resolves ties by id', async () => {
  for (const [domain, sort, expected] of [
    ['file', 'filename,-created_at', 'filename ASC,created_at DESC,id DESC'],
    ['resource', '-name,ignored,type', 'name DESC,type ASC,id ASC'],
    ['resource', 'name,-id', 'name ASC,id DESC'],
    ['prefab', '-title', 'title DESC,id DESC'],
    ['phototype', 'ignored', 'id ASC'],
    ['file', undefined, 'id ASC'],
    ['space', 'name,id', 'id DESC']
  ]) {
    const { list, calls } = fixture(domain, [], { sort, expand: 'image,author,resource,user' })
    assert.deepEqual(await list(), [])
    assert.equal(calls.length, 2)
    const { sql, args } = calls[1]
    assert.equal(sql.split(' ORDER BY ')[1]?.split(' LIMIT ')[0].replaceAll(String.fromCharCode(96), ''), expected)
    assert.deepEqual(args, ['resource', 'space'].includes(domain) ? [5,50,0] : [50,0])
    if (domain === 'prefab') assert.match(sql, /prefab=1/)
    if (domain === 'resource') assert.match(sql, /type<>'subtitle'/)
  }
})

test('prefab and space details read the scene and its script on the snapshot connection', async () => {
  for (const domain of ['prefab', 'space']) {
    const prefab = domain === 'prefab'
    const query = prefab ? { fields:'id', expand:'js' } : { fields:'id,verses.id', expand:'verses.js' }
    const db = {
      async transaction(read, options) {
        assert.deepEqual(options, { isolation:'REPEATABLE READ', readOnly:true })
        return read({
          async one(sql, args) { return (await this.query(sql, args))[0] },
          async query(sql) {
            if (sql.startsWith('SELECT * FROM meta WHERE')) return [{ id:1, prefab:1 }]
            if (sql.startsWith('SELECT * FROM space WHERE')) return [{ id:1, user_id:5 }]
            if (sql.includes('FROM verse v JOIN verse_space')) return [{ linked_space:1, id:2 }]
            if (sql.includes('FROM meta_code WHERE')) return [{ meta_id:1, js:'meta' }]
            if (sql.includes('FROM verse_code WHERE')) return [{ verse_id:2, js:'verse' }]
            assert.fail('Unexpected statement ' + sql)
          },
        })
      },
    }
    const result = await crudRoutes['v1/' + domain + '/view']({ db, error, params:{ id:1 }, user:{ id:5 }, query })
    assert.deepEqual(result, prefab ? { id:1, js:'meta' } : { id:1, verses:[{ id:2, js:'verse' }] })
  }
})

test('resource page projects shared file and author rows independently, including missing files', async () => {
  const rows = [1,2].map(id => ({ id, uuid: 'r'+id, author_id: 5, image_id: 9, file_id: id === 1 ? 9 : 12 }))
  const { list, calls } = fixture('resource', rows, {
    fields: 'id,file.url,image.id,author.roles', expand: 'author'
  }, {
    file: [{ id: 9, url: 'https://[ip]/test', filename: 'raw' }],
    user: [{ id: 5, username: 'actor', nickname: 'Name' }],
    auth_assignment: [{ user_id: 5, name: 'Admin', item_name: 'admin' }]
  })
  const shared = { image: { id: 9 }, author: { roles: ['Admin'] } }
  assert.deepEqual(await list(), [
    { id: 1, ...shared, file: { url: 'https://127.0.0.2/test' } },
    { id: 2, ...shared, file: null }
  ])
  assert.equal(calls.length, 5)
  assert.deepEqual(calls.find(x => x.sql.includes('FROM file ')).args, [[9,12]])
  assert.match(calls.at(-1).sql, /i\.name.*FROM auth_assignment/)
  assert.match(calls.at(-1).sql, /i\.type=1/)
  assert.deepEqual(calls.at(-1).args, [[5]])
})

test('nested phototype projections keep distinct authors and leave foreign resources unchanged', async () => {
  const linked = { id: 12, author_id: 6, file_id: 2, uuid: null, type: 'video' }
  const row = { id: 1, image_id: 2, author_id: 5, resource_id: 12 }
  const { list, calls } = fixture('phototype', [row, { ...row, id: 2, resource_id: 99 }], {
    fields: 'id,author.nickname,image.id,resource.author.username,resource.file.url',
    expand: 'author,image,resource.author'
  }, {
    resource: [linked], file: [{ id: 2, url: null }],
    user: [{ id: 5, nickname: 'Owner' }, { id: 6, username: 'other' }]
  })
  const shared = { image: { id: 2 }, author: { nickname: 'Owner' } }
  assert.deepEqual(await list(), [
    { id: 1, ...shared, resource: { author: { username: 'other' }, file: { url: '' } } },
    { id: 2, ...shared, resource: null }
  ])
  assert.equal(calls.length, 5)
  assert.equal(linked.uuid, null)
  assert.equal(Object.hasOwn(linked, 'hasSubtitle'), false)
})

test('spaces batch only expanded links and retain nulls for absent users and files', async () => {
  const rows = [1,2].map(id => ({ id, mesh_id: 4, file_id: 4, image_id: null, user_id: 5 }))
  const { list, calls } = fixture('space', rows, { fields: 'id,mesh.id', expand: 'mesh,image,user' }, {
    file: [{ id: 4, url: 'private' }], user: []
  })
  assert.deepEqual(await list(), [1,2].map(id => ({ id, mesh: { id: 4 }, image: null, user: null })))
  assert.equal(calls.length, 4)
  const plain = fixture('space', rows, { fields: 'id,mesh.id' })
  assert.deepEqual(await plain.list(), [{ id: 1 }, { id: 2 }])
  assert.equal(plain.calls.length, 2)
})

test('subtitle access is checked before counting or loading page relations', async () => {
  const { list, calls } = fixture('resource', [], { type: 'Subtitle', expand: 'author' })
  await assert.rejects(list, { status: 403 })
  assert.equal(calls.length, 0)
})
