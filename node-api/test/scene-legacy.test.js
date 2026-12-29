import assert from 'node:assert/strict'
import test from 'node:test'
import { decoded, hash, isRevisionJson, revision } from '../src/scenes/canonical.js'
import { moduleCounts, resourceCounts } from '../src/scenes/dependencies.js'
import { serialize } from '../src/scenes/models.js'

const depth = n => '['.repeat(n) + '1' + ']'.repeat(n)
const column = input => JSON.stringify(input)

test('valid legacy strings retain the original server revision including exact numbers and fractions', () => {
  const code = { js: 'old' }
  for (const value of ['plain', 'null', '{"x":1.0}', '[9007199254740993]', '{}', depth(510)]) {
    const row = { id: 8, data: column(value) }
    const data = decoded(decoded(row.data, true, true), false, true)
    assert.equal(revision(row, code), hash({ attributes: { id: 8, data }, code }))
    assert.equal(isRevisionJson(value), true)
  }
})

test('legacy fields with invalid nested numbers or depth remain distinct and cannot be submitted again', () => {
  for (const field of ['data', 'events', 'info']) {
    const versions = new Set()
    for (const value of ['1e400', '1e401', '{"v":-1e400}', depth(511), depth(6000)]) {
      const row = { [field]: column(value) }
      assert.equal(isRevisionJson(value), false)
      const stamp = revision(row, null)
      assert.equal(stamp, revision(row, null))
      assert.notEqual(stamp, revision({ [field]: column(column(value)) }, null))
      assert.equal(row[field], column(value))
      versions.add(stamp)
    }
    assert.equal(versions.size, 5)
  }
})

test('scene detail preserves unreadable original text and still decodes valid field projections', async () => {
  const ctx = { db: {}, query: { fields: 'data' } }
  for (const value of ['1e400', '{"name":"课件","n":1e400}', depth(6000)]) {
    assert.deepEqual(await serialize(ctx, 'verse', { data: column(value) }), { data: value })
  }
  for (const value of ['2.30', 'true', 'null', '[1,2,3]']) {
    assert.deepEqual(await serialize(ctx, 'verse', { data: column(value) }), { data: JSON.parse(value) })
  }
})

test('existing deep metadata does not hide valid scene or entity references during a correction', () => {
  const graph = '{"type":"picture","parameters":{"resource":8},"children":{"modules":[{"parameters":{"meta_id":12}}]},"extra":' + depth(6000) + '}'
  assert.deepEqual([...resourceCounts(column(graph))], [[8, 1]])
  assert.deepEqual([...moduleCounts(column(graph))], [[12, 1]])
})
