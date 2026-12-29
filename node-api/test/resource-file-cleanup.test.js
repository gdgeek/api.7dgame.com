import test from 'node:test'
import assert from 'node:assert/strict'
import { removeUnusedResourceFiles } from '../src/assets/resource-file-cleanup.js'

test('resource cleanup locks each distinct candidate in order and only removes owned files', async () => {
  const ids = Array.from({ length: 501 }, (_, i) => i + 1)
  const resources = ids.map(id => ({ file_id: id, image_id: id % 2 ? id : null })).reverse()
  const locked = [], removed = []
  const db = {
    async query(sql, [owner, candidates]) {
      assert.equal(owner, 42)
      if (sql.startsWith('SELECT')) {
        assert.match(sql, /FROM file WHERE user_id=\? AND id IN \(\?\) ORDER BY id FOR UPDATE$/)
        locked.push(candidates)
        return candidates.filter(id => id % 2).map(id => ({ id }))
      }
      assert.match(sql, /^DELETE FROM file WHERE user_id=\? AND id IN \(\?\) AND NOT EXISTS/)
      removed.push(candidates)
      return { affectedRows: candidates.length }
    },
  }
  await removeUnusedResourceFiles(db, 42, resources)
  assert.deepEqual(locked.map(batch => batch.length), [200, 200, 101])
  assert.deepEqual(locked.flat(), ids)
  assert.deepEqual(removed.flat(), ids.filter(id => id % 2))
})

test('an empty selection, foreign file or lock failure cannot run a cleanup delete', async () => {
  await removeUnusedResourceFiles({ query: assert.fail }, 1, [])
  const db = { async query(sql) { assert.ok(sql.startsWith('SELECT')); return [] } }
  await removeUnusedResourceFiles(db, 1, [{ file_id: 2 }])
  const failed = { async query() { throw new Error('lock failed') } }
  await assert.rejects(removeUnusedResourceFiles(failed, 1, [{ file_id: 2 }]), /lock failed/)
})
