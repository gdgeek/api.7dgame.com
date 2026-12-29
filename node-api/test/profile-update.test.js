import { test } from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { userRoutes } from '../src/identity/users.js'

const route = 'v1/user/update'
function fixture({ deleted, missingFile, missingOwner, failRead, owner = 19 } = {}) {
  let user = { id: 7, username: 'user', nickname: 'recent', email: 'updated@example.test', email_verified_at: 1 }
  let profile = { id: 5, user_id: 7, info: '{"current":1}', avatar_id: null, gold: 10, points: 9 }
  const authenticated = { ...user, nickname: 'older', email: null, roles: ['previous'] }
  const statements = []
  const avatar = { id: 8, url: 'http://[ip]/avatar' }
  const db = {
    async one(sql) {
      assert.match(sql, /^SELECT user_id FROM file WHERE id=/)
      return { user_id: owner }
    },
    async transaction(work, options) {
      const actor = { ...user }, row = { ...profile }
      const tx = {
        async one(sql, args) { return (await this.query(sql, args))[0] },
        async query(sql, args) {
          statements.push(sql)
          if (sql === 'SELECT id FROM user WHERE id=? LOCK IN SHARE MODE') {
            assert.deepEqual(args, [owner])
            return missingOwner ? [] : [{ id: owner }]
          }
          if (sql.includes('FROM user WHERE')) {
            assert.match(sql, /FOR UPDATE$/)
            return deleted ? [] : [{ ...actor }]
          }
          if (sql.includes('FROM user_info WHERE')) return [{ ...row }]
          if (sql.startsWith('SELECT id FROM file')) {
            assert.deepEqual(args.map(Number), [8, owner])
            assert.match(sql, /LOCK IN SHARE MODE$/)
            return missingFile ? [] : [avatar]
          }
          if (sql.startsWith('SELECT * FROM file')) return [avatar]
          if (sql.startsWith('UPDATE user SET')) Object.assign(actor, args[0])
          else if (sql.startsWith('UPDATE user_info SET')) Object.assign(row, args[0])
          else if (sql.includes('FROM auth_assignment')) return [{ item_name: 'user' }]
          else if (sql.includes('FROM organization')) {
            if (failRead) throw new Error('profile response failed')
            return [{ id: 3, title: 'current' }]
          } else assert.fail('Unexpected statement ' + sql)
          return { affectedRows: 1 }
        },
      }
      const result = await work(tx)
      assert.equal(options?.isolation, 'READ COMMITTED')
      user = actor
      profile = { ...row, info: '{"later":1}' }
      return result
    },
  }
  const update = body => userRoutes[route]({
    route, body, db, env: {}, user: authenticated, error, req: { headers: { host: '127.0.0.1:8081' } }
  })
  return { update, statements, state: () => ({ user, profile, authenticated }) }
}

test('partial profile edits preserve concurrent account changes and return the saved snapshot', async () => {
  const { update, state } = fixture()
  const { data } = await update({ avatar_id: '8' })
  assert.deepEqual(data.userData, { username: 'user', nickname: 'recent' })
  assert.equal(data.email, 'updated@example.test')
  assert.equal(data.emailVerified, true)
  assert.deepEqual(data.roles, ['user'])
  assert.deepEqual(data.organizations, [{ id: 3, title: 'current' }])
  assert.deepEqual(data.userInfo, {
    info: { current: 1 }, avatar: { id: 8, url: 'http://127.0.0.1/avatar' }, gold: 10, points: 9
  })
  assert.equal(state().user.nickname, 'recent')
  assert.equal(state().authenticated.nickname, 'recent')
})

test('avatar updates lock accounts in id order before the file, including same-owner edits', async () => {
  for (const owner of [3, 7, 19]) {
    const { update, statements } = fixture({ owner })
    await update({ avatar_id: 8 })
    const locks = statements.slice(0, statements.findIndex(sql => sql.startsWith('SELECT id FROM file')))
    assert.deepEqual(locks.map(sql => sql.endsWith('FOR UPDATE') ? 7 : owner), [...new Set([7, owner])].sort((a, b) => a - b))
  }
})

test('profile JSON text preserves apostrophes and matches structured info', async () => {
  const values = [{ display:"O'Reilly" }, { title:"one','other':'two" }, ["one','two"], { "user's":{ note:"ok" } }]
  for (const expected of values) {
    for (const info of [expected, JSON.stringify(expected)]) {
      const { update } = fixture()
      assert.deepEqual((await update({ info })).data.userInfo.info, expected)
    }
  }
  const { update } = fixture()
  assert.deepEqual((await update({ info:"{'legacy':[1,null]}" })).data.userInfo.info, { legacy:[1, null] })
})

test('profile info rejects values that cannot be stored before changing the nickname', async () => {
  const deep = Array.from({ length:101 }).reduce(value => [value], 'ok')
  for (const info of [{ a:'\uD800' }, [{ ['\uDFFF']:true }], deep, { ['x'.repeat(65536)]:1 },
    { n:Infinity }, '{"n":1e400}']) {
    const { update, statements, state } = fixture()
    await assert.rejects(update({ info, nickname:'pending' }), { status:400, message:'用户资料无效' })
    assert.deepEqual(statements, [])
    assert.equal(state().authenticated.nickname, 'older')
  }
})

test('explicit null or empty profile fields remain distinct from omitted fields', async () => {
  for (const nickname of [null, '', 'changed']) {
    const { update, state } = fixture()
    const { data } = await update({ nickname, avatar_id: '', info: null })
    assert.equal(state().user.nickname, nickname)
    assert.equal(data.userData.nickname, nickname)
    assert.equal(data.userInfo.info, null)
    assert.equal(data.userInfo.avatar, null)
  }
  const { update, statements } = fixture()
  await update({})
  assert.equal(statements.some(q => q.startsWith('UPDATE user_info')), false)
})

test('an account or avatar removed after initial validation fails before any profile write', async () => {
  for (const [options, status] of [[{ deleted: true }, 401], [{ missingFile: true }, 400], [{ missingOwner: true }, 400]]) {
    const { update, statements } = fixture(options)
    await assert.rejects(update({ nickname: 'changed', avatar_id: 8 }), { status })
    assert.ok(statements.every(sql => sql.startsWith('SELECT')))
  }
})

test('a failed local response read rolls back and leaves the request actor unchanged', async () => {
  const { update, state } = fixture({ failRead: true })
  await assert.rejects(update({ nickname: 'changed', info: { level: 2 } }), /profile response failed/)
  assert.equal(state().user.nickname, 'recent')
  assert.equal(state().authenticated.nickname, 'older')
  assert.equal(state().profile.info, '{"current":1}')
})
