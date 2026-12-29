import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import AdmZip from 'adm-zip'
import { initialize } from '../src/assets/initialization.js'
import { parseIntegerJson, stringifyIntegerJson } from '../src/json-integers.js'
import { error, readBody } from '../src/http.js'
import { xml } from '../src/format.js'
import { exportScene, parseZip, remap } from '../src/assets/packages.js'

const first = '9007199254740992', second = '9007199254740993'
const raw = '{"min":-9223372036854775808,"max":9223372036854775807,"next":9007199254740993}'
const encoded = `[{"meta_id":${first},"resource":${second}},{"meta_id":${second},"resource":"${second}"}]`
const input = `{"data":${encoded}}`
const map = new Map([[first, 10], [second, 11]])

test('JSON and ZIP imports keep adjacent numeric ids distinct while remapping scene data', async t => {
  const req = Readable.from([Buffer.from(input)])
  req.method = 'POST'
  req.headers = { 'content-type':'application/json' }
  const ctx = { req, route:'v1/scene-package/import' }
  await readBody(ctx)

  const dir = await mkdtemp(join(tmpdir(), 'scene-import-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const path = join(dir, 'scene.zip')
  const zip = new AdmZip()
  zip.addFile('scene.json', Buffer.from(input))
  await writeFile(path, zip.toBuffer())
  const zipped = await parseZip({ files:{ file:{ path } }, error })
  for (const data of [ctx.body.data, zipped.data, encoded]) {
    assert.deepEqual(remap(data, map, map), [{ meta_id:10, resource:11 }, { meta_id:11, resource:second }])
  }
  assert.equal(String(zipped.data[0].resource), second)
})

test('scene export projections keep 64-bit values numeric in JSON and XML', async () => {
  const db = {
    async one(sql) {
      if (sql.includes('FROM verse WHERE')) return { id:1, info:raw, data:raw, author_id:7 }
      return null
    },
    async query(sql) {
      if (sql.includes('FROM meta WHERE')) return [{ id:4, data:raw, events:raw }]
      if (sql.includes('FROM resource r JOIN')) return [{ id:9, info:raw }]
      return []
    },
  }
  const result = await exportScene({ db, error, params:{ id:1 }, user:{ id:7 } })
  for (const field of [result.verse.info, result.verse.data, result.metas[0].data, result.metas[0].events, result.resources[0].info]) {
    assert.equal(JSON.stringify(field), raw)
    assert.ok(xml(field).includes('<next>' + second + '</next>'))
  }
})

test('resource info and storage preserve signed integers without coercing strings or floating point', () => {
  const info = parseIntegerJson(raw)
  assert.equal(stringifyIntegerJson(info), raw)
  const values = { type:'image', info }
  initialize(values)
  assert.equal(stringifyIntegerJson(values.info), raw)
  const other = '[9223372036854775808,-9223372036854775809,1.2345678901234567,9007199254740993e1,"9007199254740993"]'
  assert.deepEqual(parseIntegerJson(other), JSON.parse(other))
  assert.throws(() => parseIntegerJson('{"x":9007199254740993,'), SyntaxError)
})
