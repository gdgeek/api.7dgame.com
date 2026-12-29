import test from 'node:test'
import assert from 'node:assert/strict'
import { exportScene } from '../src/assets/packages.js'
import { validateBindings } from '../src/database.js'
import { error } from '../src/http.js'

function fixture(owner = 1, count = 3) {
  const calls = []
  const ids = Array.from({ length:count }, (_, index) => index + 1)
  const links = [3,2,3,4].map(resource_id => ({ meta_id:1, resource_id }))
  const db = {
    async one(sql, args) { return (await this.query(sql, args))[0] ?? null },
    async query(sql, args) {
      validateBindings(sql, args)
      calls.push({ sql, args })
      const batch = [args[0]].flat()
      if (sql === 'SELECT * FROM verse WHERE id=?') return [{ id:9, author_id:owner, image_id:1 }]
      if (sql.includes('FROM verse WHERE id=') || sql.includes('FROM group_user')) return []
      if (sql.includes('FROM verse_code')) return [{ verse_id:9, blockly:'v', lua:null, js:null, code_id:5 }]
      if (sql.includes('FROM meta WHERE')) return ids.map(id => ({ id, author_id:id, image_id:id }))
      if (sql.includes('FROM meta_resource')) return links
      if (sql.includes('FROM resource r JOIN')) return [{ id:2, file_id:1, image_id:1 }, { id:3, file_id:2 }]
      if (sql.includes('FROM file WHERE')) {
        return batch.filter(id => id !== 2).map(id => ({ id, url:'https://[ip]/' + id }))
      }
      if (sql.includes('FROM meta_code')) {
        return batch.filter(id => id !== 3).map(id => ({
          meta_id:id, blockly:'meta', code_id:id, lua:id === 2 ? '' : null, js:null,
        }))
      }
      if (sql.includes('FROM code WHERE')) return batch.map(id => ({ id, lua:'old' + id, js:'js' + id }))
      assert.fail('Unexpected query ' + sql)
    },
  }
  const ctx = { db, user:{ id:1, roles:['user'] }, req:{ headers:{ host:'127.0.0.1:8000' } }, params:{ id:'9' }, error }
  return { ctx, calls, links }
}

test('scene packages keep link order, missing files, and empty script overrides', async () => {
  const { ctx, calls, links } = fixture()
  const { verse, metas, resources, metaResourceLinks } = await exportScene(ctx)
  assert.deepEqual(verse.verseCode, { blockly:'v', lua:'old5', js:'js5' })
  assert.deepEqual(metas.map(m => m.metaCode), [
    { blockly:'meta', lua:'old1', js:'js1' }, { blockly:'meta', lua:'', js:null }, null,
  ])
  assert.deepEqual(metas.map(m => m.editable), [true,false,false])
  assert.deepEqual(metaResourceLinks, links)
  assert.deepEqual(metas[0].resources.map(r => r.id), [3,2,3])
  assert.deepEqual(metas[1].resources, [])
  assert.equal(metas[1].image, null)
  assert.equal(resources[1].file, null)
  assert.deepEqual(verse.image, { id:1, url:'https://127.0.0.1/1' })
  assert.deepEqual(resources[0].file, verse.image)
  assert.deepEqual(calls.filter(c => c.sql.includes('FROM file WHERE')).map(c => c.args), [[[1,2,3]]])
  assert.deepEqual(calls.filter(c => c.sql.includes('FROM meta_code')).map(c => c.args), [[[1,2,3]]])
})

test('large exports bound secondary lookups and do not fetch relations before permission checks', async () => {
  const denied = fixture(2)
  await assert.rejects(exportScene(denied.ctx), { status:403 })
  assert.ok(denied.calls.every(({ sql }) => /FROM (verse |group_user )/.test(sql)))
  const { ctx, calls } = fixture(1, 401)
  const result = await exportScene(ctx)
  assert.equal(result.metas[400].metaCode.lua, 'old401')
  const lengths = table => calls.filter(c => c.sql.includes('FROM ' + table + ' WHERE')).map(c => c.args[0].length)
  assert.deepEqual(lengths('file'), [200,200,1])
  assert.deepEqual(lengths('meta_code'), [100,100,100,100,1])
})
