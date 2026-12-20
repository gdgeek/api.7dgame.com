import test from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { wechatRoutes } from '../src/identity/wechat.js'
import { createAccount } from '../src/identity/users.js'
import { passwordErrors } from '../src/identity/common.js'

const env = { ENABLE_WECHAT_LOGIN:'1', WECHAT_APP_ID:'fixture', WECHAT_SECRET:'fixture', WECHAT_TOKEN:'fixture' }
const token = 'Fixture-WeChat-scan'
const row = { token, openid:'local', id:1, user_id:23 }
const action = name => wechatRoutes['v1/wechat/' + name]

test('ambiguous, dangling, inactive and case-folded WeChat credentials cannot mint or bind a session', async () => {
  for (const [wechat, wx] of [
    [[row], [row]], [[], [row, { ...row, user_id:24 }]],
    [[{ ...row, token:token.toLowerCase() }], []], [[row], []], [[], [row]],
  ]) {
    const db = {
      async query(sql) {
        assert.match(sql, /^SELECT /)
        return sql.includes('FROM wx ') ? wx : wechat
      },
      async one(sql) {
        assert.match(sql, /FROM user WHERE id=\? AND status=10/)
        return null
      },
    }
    const ctx = { env, error, db, req:{headers:{}}, query:{token}, body:{token, username:'local', password:'Example!92'} }
    assert.deepEqual(await action('refresh')(ctx), {success:false,message:'pending'})
    for (const name of ['login','register']) {
      await assert.rejects(action(name)(ctx), {status:400, message:'no wechat'})
    }
  }
})

test('a new account cannot reuse old role or organization assignments', async () => {
  for (const table of ['auth_assignment','user_organization']) {
    const inserted = []
    const db = {
      async query(sql) { inserted.push(sql.split('(')[0]); return {insertId:77} },
      async one(sql) {
        assert.match(sql, /FOR UPDATE$/)
        return sql.includes('FROM '+table+' ') ? {user_id:77} : null
      },
    }
    await assert.rejects(createAccount(db,'fixture','!'), {status:403})
    assert.deepEqual(inserted, ['INSERT INTO user'])
  }
})

test('password policy checks both full identifiers and prefixes with their own minimum length', () => {
  for (const key of ['username','email']) {
    assert.deepEqual(passwordErrors('Aa5!a@x.com',{[key]:'A@x.com'}),['密码不能包含用户名或邮箱信息'])
    assert.deepEqual(passwordErrors('Aa5!a@x.com',{[key]:'a@example.test'}),[])
    assert.deepEqual(passwordErrors('Aa5!Sample',{[key]:'sample@example.test'}),['密码不能包含用户名或邮箱信息'])
  }
})
