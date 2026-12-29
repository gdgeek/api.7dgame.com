import test from 'node:test'
import assert from 'node:assert/strict'
import { serialize, serializePage, verseResources } from '../src/scenes/models.js'
import { validateBindings } from '../src/database.js'

const scenes = [1,2,3].map(id => ({ id, author_id:7 }))
const metaIds = [[5,2],[2,5],[]]
const resourceIds = [[4,3],[3,4],[]]
const media = id => ({ id, file_id:1, type:'video', uuid:'r' + id, author_id:7 })

function fixture(query) {
  const calls = []
  const db = {
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      if (sql.includes('FROM meta WHERE id IN (SELECT meta_id')) {
        return metaIds[args[0] - 1].map(id => ({ id, author_id:7, prefab:id % 2 }))
      }
      if (sql === verseResources) return resourceIds[args[0] - 1].map(media)
      if (sql.includes('FROM meta_resource WHERE')) {
        return [5,2].flatMap(meta_id => [3,4,3].map(resource_id => ({ meta_id, resource_id })))
      }
      if (sql.includes('FROM resource WHERE')) return args[0].map(media)
      if (sql.includes('FROM resource_subtitle')) return [{ media_resource_id:4 }]
      if (sql.includes('FROM file WHERE')) return [{ id:1, url:'https://[ip]/data' }]
      if (sql.includes('FROM user WHERE')) return [{ id:7, nickname:'Owner', username:'owner' }]
      if (sql.includes('FROM auth_assignment')) return [{ user_id:7, name:'user' }]
      if (sql.includes('FROM meta_code')) return [{ meta_id:2, js:'script' }]
      assert.fail('Unexpected statement ' + sql)
    },
  }
  const ctx = {
    db, user:{ id:7 }, query, req:{ headers:{ host:'127.0.0.1:9876' } },
    env:{ ENABLE_DEV_SUBTITLE_RESOURCES:'1' },
  }
  return { ctx, calls }
}

test('verse pages reuse related projections while keeping each scene selection in its own order', async () => {
  const { ctx, calls } = fixture({
    fields:'id,metas.id,metas.author.roles,metas.metaCode.js,resources.id,resources.file.url,resources.author.roles',
    expand:'metas.author,metas.metaCode,resources.author',
  })
  const rows = await serializePage(ctx, 'verse', scenes)
  const author = { roles:['user'] }
  assert.deepEqual(rows, scenes.map(({ id }, i) => ({
    id, metas:metaIds[i].map(id => ({ id, author, metaCode:id === 2 ? { js:'script' } : null })),
    resources:resourceIds[i].map(id => ({ id, file:{ url:'https://127.0.0.1/data' }, author })),
  })))
  assert.equal(calls.filter(c => c.sql.includes('FROM file WHERE')).length, 1)
  assert.equal(calls.filter(c => c.sql.includes('FROM user WHERE')).length, 2)
  assert.deepEqual(calls.filter(c => c.sql.includes('FROM meta_code')).map(c => c.args), [[[5,2]]])
})

test('only nested meta resources include subtitle availability and repeated links', async () => {
  const query = { fields:'id,metas.id,metas.resources.id,metas.resources.hasSubtitle,resources.id,resources.hasSubtitle',
    expand:'metas,resources' }
  for (const detail of [true,false]) {
    const { ctx, calls } = fixture(query)
    const first = detail ? await serialize(ctx, 'verse', scenes[0]) : (await serializePage(ctx, 'verse', scenes))[0]
    assert.deepEqual(first.resources, [{ id:4 },{ id:3 }])
    for (const meta of first.metas) {
      assert.deepEqual(meta.resources, [3,4,3].map(id => ({ id, hasSubtitle:id === 4 })))
    }
    assert.equal(calls.filter(c => c.sql.includes('FROM resource_subtitle')).length, 1)
  }
  const plain = fixture({ fields:'id' })
  assert.deepEqual(await serializePage(plain.ctx, 'verse', scenes), [{ id:1 },{ id:2 },{ id:3 }])
  assert.equal(plain.calls.length, 0)
})

test('verse projection batches span scene boundaries and preserve previously rendered entities', async () => {
  const first = Array.from({ length:200 }, (_, i) => i + 1)
  const links = [first,[100,201,1],[]]
  const batches = []
  const db = {
    async query(sql, args) {
      validateBindings(sql, args)
      if (sql.includes('FROM meta WHERE id IN (SELECT meta_id')) {
        return links[args[0] - 1].map(id => ({ id }))
      }
      if (sql.includes('FROM meta_code')) {
        batches.push(args[0])
        return args[0].map(meta_id => ({ meta_id, js:String(meta_id) }))
      }
      assert.fail('Unexpected statement ' + sql)
    },
  }
  const query = { fields:'id,metas.id', expand:'metas.js' }
  const rows = await serializePage({ db, query }, 'verse', scenes)
  assert.deepEqual(batches, [first.slice(0,100), first.slice(100), [201]])
  assert.deepEqual(rows, scenes.map(({ id }, i) => ({
    id, metas:links[i].map(id => ({ id, js:String(id) })),
  })))
})
