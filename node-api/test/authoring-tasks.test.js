import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { readBody, error } from '../src/http.js'
import { task } from '../src/scenes/tasks.js'

const step = { key: 'start', tool: 'xrugc_open_authoring_object', input: {} }
const plan = (id, input) => ({ taskId: id, name: '任务', steps: [{ ...step, input }] })
const encode = body => JSON.stringify(body, (_, value) => {
  if (typeof value === 'bigint') return JSON.rawJSON(String(value))
  return value === Infinity ? JSON.rawJSON('1e400') : value
})

function fixture() {
  let row
  const db = {
    transaction: fn => fn(db),
    async one(sql) {
      if (sql.startsWith('SELECT id FROM user')) return { id: 2 }
      if (sql.startsWith('SELECT COUNT')) return { n: 0 }
      return row
    },
    async query(sql, [fields]) {
      if (sql.startsWith('INSERT')) row = fields
      else Object.assign(row, fields)
    }
  }
  const id = randomUUID(), claimId = randomUUID()
  async function send(action, body) {
    const req = Readable.from(body ? [Buffer.from(encode(body))] : [])
    req.method = action === 'view' ? 'GET' : action === 'checkpoint' ? 'PUT' : 'POST'
    req.headers = { 'content-type': 'application/json' }
    const ctx = { req, route: 'v1/authoring-task/' + action, error, db, user: { id: 2 }, params: { id } }
    await readBody(ctx)
    return task(ctx, action)
  }
  const update = result => send('checkpoint', {
    revision: 2, claimId, release: true,
    progress: { index: 1, status: 'complete', states: [{ key: step.key, status: 'done', result }] }
  })
  return { send, id, claimId, update, current: () => row }
}

test('task evidence preserves signed integral literals, shape and immutable plan conflicts', async () => {
  const { id, send, claimId, update, current } = fixture()
  const input = { next: 9007199254740993n, tree: [{}, []] }
  const created = await send('create', plan(id, input))
  assert.equal(JSON.stringify(created.plan[0].input), encode(input))
  assert.ok(current().plan.includes('9007199254740993'))
  assert.equal((await send('create', plan(id, { tree: [{}, []], next: input.next }))).revision, 1)
  await assert.rejects(send('create', plan(id, { ...input, next: 9007199254740992n })), { status: 409 })
  await send('claim', { claimId, revision: 1 })
  const pair = [-9223372036854775808n, 9223372036854775807n]
  const saved = await update(pair)
  assert.equal(JSON.stringify(saved.progress.states[0].result), encode(pair))
  assert.equal(JSON.stringify((await send('view')).progress.states[0].result), encode(pair))
  assert.equal(current().lease_id, null)
})

test('invalid names, numbers and text never create or advance a task or release a lease', async () => {
  const { id, send, claimId, update, current } = fixture()
  await assert.rejects(send('create', { ...plan(id, {}), name: '坏\ud800' }), { status: 400 })
  const broken = [{ n: Infinity }, { key: '\udc00' }, { ['\ud800']: 1 }]
  for (const input of broken) await assert.rejects(send('create', plan(id, input)), { status: 400 })
  assert.equal(current(), undefined)
  await send('create', plan(id, { name: '实验𠮷' }))
  await send('claim', { claimId, revision: 1 })
  const original = { ...current() }
  for (const result of broken) {
    await assert.rejects(update(result), { status: 400 })
    assert.deepEqual(current(), original)
  }
  assert.equal((await update({ value: '有效' })).revision, 3)
})
