import assert from 'node:assert/strict'
import test from 'node:test'
import { error } from '../src/http.js'
import { userRoutes } from '../src/identity/users.js'
import { update } from '../src/management/commands.js'
import { actorRows } from './fixtures/management.js'

const duplicate = () => Object.assign(new Error('database details'), { errno:1062 })

test('legacy creation reports a late username conflict in its original error format', async () => {
  const username = 'late_name'
  const db = {
    one:async () => null,
    transaction:work => work({
      async query() { throw duplicate() },
      async one(sql, params) {
        assert.match(sql, /FROM user WHERE username=\?/)
        assert.deepEqual(params, [username])
        return { id:9 }
      },
    }),
  }
  await assert.rejects(userRoutes['v1/person/create']({
    db, error, user:{ roles:['admin'] }, env:{ ENABLE_LEGACY_PERSON_CREATE:'1' },
    body:{ username, password:'Fixture-Only5' },
  }), { status:400, message:'This username has already been taken.' })
})

test('only a duplicate address belonging to another user reports an email conflict', async () => {
  const email = 'next@example.invalid'
  for (const scenario of ['taken','same-user','unknown','profile','connection']) {
    const lookups = []
    const db = {
      transaction:work => work({
        async one(sql, args) {
          if (sql.endsWith('FOR UPDATE')) return { id:7, email:'current@example.invalid' }
          lookups.push([sql, args])
          return scenario === 'unknown' ? null : { id:scenario === 'same-user' ? 7 : 8 }
        },
        async query(sql, args) {
          const actor = actorRows(sql, args)
          if (actor) return actor
          if (sql.includes('FROM auth_assignment')) return []
          if (scenario === 'connection') throw new Error('database unavailable')
          if (scenario === 'profile' && sql.startsWith('UPDATE user SET')) return { affectedRows:1 }
          throw duplicate()
        },
      }),
    }
    let status
    const response = await update({ db, user:{ id:2, roles:['admin'] }, body:{ id:7, email }, status:value => { status = value } })
    assert.deepEqual(lookups, ['profile','connection'].includes(scenario)
      ? [] : [['SELECT id FROM user WHERE email=?', [email]]])
    assert.deepEqual([status,response], scenario === 'taken'
      ? [409,{ code:4002, message:'用户名或邮箱已存在' }]
      : [500,{ code:5000, message:'更新用户失败' }])
  }
})
