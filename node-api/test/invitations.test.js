import { test } from 'node:test'
import assert from 'node:assert/strict'
import { invitations, invite } from '../src/management/invitations.js'

test('lists unique invitations in bounded batches, including empty scans and vanished hashes', async () => {
  const names = Array.from({ length: 135 }, (_, i) => 'invite:' + String(i).padStart(3, '0')).reverse()
  const scans = [['1', names.slice(0, 2)], ['2', []], ['0', [names[0], ...names, 'invite:gone', 'invite:incomplete']]]
  const batches = []
  const read = key => {
    if (key === 'invite:gone') return {}
    if (key === 'invite:incomplete') return { remaining: '1' }
    return { quota: '3', remaining: '2', expiresAt: '4102444800', creatorId: '001', createdAt: key === 'invite:134' ? '3' : '2' }
  }
  const redis = {
    async scan() { return scans.shift() },
    async hgetall(key) { batches.push([key]); return read(key) },
    pipeline(commands) {
      assert.ok(commands.every(([op]) => op === 'hgetall'))
      batches.push(commands.map(([, key]) => key))
      return { exec: async () => commands.map(([, key]) => [null, read(key)]) }
    }
  }
  const rows = await invitations({ redis })
  assert.equal(rows.length, 135)
  assert.equal(rows[0].code, '134')
  assert.deepEqual(rows.slice(1).map(row => row.code), names.slice(1).reverse().map(key => key.slice(7)))
  assert.ok(rows.every(row => row.creatorId === '001' && row.status === 'active'))
  assert.deepEqual(batches.flat(), [...names, 'invite:gone', 'invite:incomplete'])
  assert.ok(batches.length < 5 && batches.every(batch => batch.length <= 64))
})

test('fails the whole invitation list on a Redis command error', async () => {
  const lost = new Error('hash read failed')
  const redis = {
    async scan() { return ['0', ['invite:first', 'invite:second']] },
    pipeline() { return { exec: async () => [[null, { quota: '1' }], [lost, null]] } }
  }
  await assert.rejects(invitations({ redis }), error => error === lost)
})

function request(body, collisions = 0) {
  const calls = []
  const ctx = {
    user: { id: 4, username: 'four', nickname: 'teacher' },
    body, status(value) { this.statusCode = value },
    redis: {
      async eval(script, count, key, ttl, ...args) {
        const data = {}
        for (let i = 0; i < args.length; i += 2) data[args[i]] = args[i + 1]
        calls.push({ script, count, key, ttl, data })
        return calls.length > collisions ? 1 : 0
      }
    }
  }
  return { ctx, calls, create: () => invite(ctx) }
}

test('invitation lifetime follows decimal input and is safe before hitting Redis', async () => {
  const week = 604800
  for (const [expiresIn, expected] of [
    [1, 1], [' 30 ', 30], [60.9, 60], ['3e2', 300], ['0', week], [-1, week], ['1day', week],
    [true, week], [[90], week], [null, week], ['9'.repeat(350), week], [Number.MAX_SAFE_INTEGER, week]
  ]) {
    const { create, calls } = request({ quota: '2', expiresIn, note: 'demo' })
    const { code, data } = await create()
    assert.equal(code, 0)
    assert.equal(data.expiresAt - data.createdAt, expected, String(expiresIn))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].ttl, expected)
    assert.equal(calls[0].key, 'invite:' + data.code)
    assert.equal(calls[0].count, 1)
    assert.deepEqual({ code: data.code, ...calls[0].data }, data)
  }
})

test('invalid invitation quotas cannot write, and active codes are not overwritten on collision', async () => {
  for (const quota of ['0x10', '0b10', '2days', 0, -1, null, true, [3], 2147483648, '1'.repeat(350)]) {
    const { calls, create, ctx } = request({ quota })
    assert.deepEqual(await create(), { code: 4001, message: '可注册人数必须为正整数' })
    assert.equal(ctx.statusCode, 400)
    assert.equal(calls.length, 0)
  }
  const { calls, create } = request({ quota: 2.8 }, 1)
  const result = await create()
  assert.equal(calls.length, 2)
  assert.equal(result.data.quota, 2)
  assert.equal(result.data.remaining, 2)
  assert.match(calls[0].script, /EXISTS.*return 0[\s\S]*HSET[\s\S]*EXPIRE/)
  assert.equal('invite:' + result.data.code, calls[1].key)
})
