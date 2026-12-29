import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storeUploadPart } from '../src/assets/upload-parts.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'xrugc-parts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const part = join(root, 'asset.part')
  const source = { path: join(root, 'incoming'), size: 3 }
  const target = join(root, 'final')
  await writeFile(part, 'abc')
  await writeFile(source.path, 'def')
  await writeFile(target, 'old')
  const md5 = createHash('md5').update('abcdef').digest('hex')
  const finish = overrides => storeUploadPart({
    part, source, offset: 3, uploaded: 6, size: 6, md5, destination: () => target, ...overrides
  })
  return { root, part, source, target, finish }
}

test('read failures during a restart or continuation keep the old prefix and clean the staging file', async t => {
  const { root, part, target, finish } = await fixture(t)
  for (const offset of [0, 3]) {
    const source = { path: join(root, 'gone'), size: 6 - offset }
    await assert.rejects(finish({ offset, source }), { code: 'ENOENT' })
    assert.equal(await readFile(part, 'utf8'), 'abc')
    assert.equal(await readFile(target, 'utf8'), 'old')
    assert.deepEqual((await readdir(root)).sort(), ['asset.part', 'final', 'incoming'])
  }
  assert.equal(await finish(), target)
})

test('a queued retry sees the last confirmed offset after a failed publish', async t => {
  const { part, target, finish } = await fixture(t)
  const failure = new Error('destination unavailable')
  const first = finish({ destination: async () => {
    assert.equal(await readFile(part, 'utf8'), 'abcdef')
    assert.equal(await readFile(target, 'utf8'), 'old')
    throw failure
  } })
  const retry = finish()
  await assert.rejects(first, err => err === failure)
  assert.equal(await retry, target)
  assert.equal(await readFile(target, 'utf8'), 'abcdef')
  await assert.rejects(readFile(part), { code: 'ENOENT' })
})

test('an old prefix survives errors and becomes destination-specific after the next accepted chunk', async t => {
  const { root, part, source, target, finish } = await fixture(t)
  const legacy = join(root, 'legacy.part')
  await rename(part, legacy)
  await assert.rejects(finish({ legacy, offset: 2 }), { status: 400 })
  await assert.rejects(finish({ legacy, md5: 'a'.repeat(32) }), { status: 400 })
  assert.equal(await readFile(legacy, 'utf8'), 'abc')
  await assert.rejects(readFile(part), { code: 'ENOENT' })
  const md5 = createHash('md5').update('abcdefghi').digest('hex')
  assert.equal(await finish({ legacy, size: 9, md5 }), null)
  assert.equal(await readFile(part, 'utf8'), 'abcdef')
  await assert.rejects(readFile(legacy), { code: 'ENOENT' })
  await writeFile(source.path, 'ghi')
  const rest = { legacy, offset: 6, size: 9, uploaded: 9, md5 }
  await assert.rejects(finish({ ...rest, part: join(root, 'other.part') }), { status: 400 })
  assert.equal(await finish(rest), target)
  assert.equal(await readFile(target, 'utf8'), 'abcdefghi')
})

test('a new destination never resets an unclaimed old prefix with the same digest', async t => {
  const { root, part, finish } = await fixture(t)
  const legacy = join(root, 'legacy.part')
  await writeFile(legacy, 'old')
  await finish({ legacy, offset: 0, uploaded: 3 })
  assert.equal(await readFile(part, 'utf8'), 'def')
  assert.equal(await readFile(legacy, 'utf8'), 'old')
})
