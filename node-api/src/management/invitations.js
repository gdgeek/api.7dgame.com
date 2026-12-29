import { randomBytes } from 'node:crypto'
import { now } from '../identity/common.js'
import { fail, integer, invalid, string } from './contract.js'

export async function invitations(ctx) {
  let cursor = '0'
  const keys = new Set()
  do {
    const [next, rows] = await ctx.redis.scan(cursor, 'MATCH', 'invite:*', 'COUNT', 100)
    cursor = next
    for (const key of rows) keys.add(key)
  } while (cursor !== '0')
  const results = []
  for (const key of keys) {
    const data = await ctx.redis.hgetall(key)
    if (data.quota == null) continue
    const expiresAt = +data.expiresAt || 0
    const remaining = +data.remaining || 0
    results.push({ code: key.slice('invite:'.length), quota: +data.quota, remaining, expiresAt,
      creatorId: data.creatorId ?? '', creatorName: data.creatorName ?? '', note: data.note ?? '',
      createdAt: +data.createdAt || 0, status: expiresAt <= now() ? 'expired' : remaining <= 0 ? 'used_up' : 'active' })
  }
  return results.sort((a, b) => b.createdAt - a.createdAt)
}

export async function invite(ctx) {
  const { user, body } = ctx
  const quota = Math.trunc(Number(string(body.quota) || (typeof body.quota === 'number' ? body.quota : 0)))
  if (!Number.isSafeInteger(quota) || quota < 1) return invalid(ctx, '可注册人数必须为正整数')
  const ttl = integer(body.expiresIn) > 0 ? integer(body.expiresIn) : 604800
  const createdAt = now()
  const data = { quota, remaining: quota, expiresAt: createdAt + ttl, creatorId: user.id,
    creatorName: user.nickname ?? user.username ?? '', note: string(body.note), createdAt }
  // Claim the random code and set its expiry atomically, so a collision cannot replace an active invitation.
  for (let i = 0; i < 4; i++) {
    const code = randomBytes(4).toString('hex')
    const saved = await ctx.redis.eval(`
      if redis.call('EXISTS', KEYS[1]) > 0 then return 0 end
      redis.call('HSET', KEYS[1], unpack(ARGV,2))
      return redis.call('EXPIRE', KEYS[1], ARGV[1])`,
    1, 'invite:' + code, ttl, ...Object.entries(data).flat())
    if (saved) return { code: 0, data: { code, ...data } }
  }
  return fail(ctx, 500, 5000, '创建邀请失败')
}

export async function revokeInvitation(ctx) {
  const count = await ctx.redis.del('invite:' + string(ctx.body.code))
  return count ? { code: 0, message: '邀请已撤销' } : fail(ctx, 404, 4004, '邀请码不存在或已过期')
}

export async function records(ctx) {
  return ctx.db.query(`SELECT ir.id,ir.invite_code,ir.inviter_id,ir.invitee_id,ir.created_at,u.username,u.email
    FROM invitation_record ir JOIN user u ON u.id=ir.invitee_id WHERE ir.invite_code=? ORDER BY ir.created_at DESC`, [string(ctx.query.code)])
}
