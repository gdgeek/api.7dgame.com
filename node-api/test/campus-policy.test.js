import assert from 'node:assert/strict'
import { test } from 'node:test'
import { campusRole, parseCampusSelection, selectCampusTargets } from '../src/assets/campus-policy.js'

test('campus selection normalizes IDs before deciding whether the operation is a batch', () => {
  for (const input of [null, undefined, '  ', '[]', []]) {
    assert.deepEqual(parseCampusSelection(input, 'single'), { requested: [], batch: true })
  }
  for (const input of [' 07,4,7 ', '["07",4,7]', [7, '04', 7]]) {
    assert.deepEqual(parseCampusSelection(input, 'single'), { requested: [7, 4], batch: true })
  }
  assert.deepEqual(parseCampusSelection(['007', 7]), { requested: [7], batch: false })
  for (const scope of [' batch ', 'BULK', 'All', ['batch']]) {
    assert.deepEqual(parseCampusSelection('7', scope), { requested: [7], batch: true })
  }
  for (const input of [7, {}, false]) assert.equal(parseCampusSelection(input).error, 'user_ids 必须为数组')
  for (const input of [[true], [0], '1, 2', [1.5], '1,', [Number.MAX_SAFE_INTEGER + 1]]) {
    assert.equal(parseCampusSelection(input).error, 'user_ids 仅允许正整数')
  }
})

test('campus roles reject unassigned targets and respect the most privileged assignment', () => {
  for (const actor of ['manager', 'admin', 'root']) {
    assert.equal(campusRole([actor], ['custom']), undefined)
    assert.equal(campusRole([actor], ['user', 'root']), undefined)
    assert.equal(campusRole([actor], ['user', 'admin']), actor === 'root' ? 'admin' : undefined)
    assert.equal(campusRole([actor], ['user', 'manager']), 'manager')
    assert.equal(campusRole([actor], ['user']), 'user')
  }
  assert.equal(campusRole(['user'], ['user']), undefined)
})

test('campus selection keeps request order and reports skipped roles without hiding inaccessible IDs', () => {
  const members = new Map([[4, 'user'], [5, 'manager'], [6, 'user']].map(([id, role]) =>
    [id, { user: { id, username: String(id) }, role }]))
  const select = (input, scope) => selectCampusTargets(parseCampusSelection(input, scope), members)
  assert.deepEqual(select([6, 5, 4]), {
    targets: [members.get(6).user, members.get(4).user],
    skipped: [{ user_id: 5, username: '5', role: 'manager', reason: '统一操作不处理 root/admin/manager 账号' }]
  })
  assert.deepEqual(select([]).targets, [members.get(4).user, members.get(6).user])
  assert.deepEqual(select([5]).targets, [members.get(5).user])
  assert.deepEqual(select([5], 'all').targets, [])
  assert.deepEqual(select([4, 5, 8, 9]), { deniedId: 8 })
})
