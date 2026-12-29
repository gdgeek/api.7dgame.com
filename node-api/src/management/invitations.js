import { randomBytes } from 'node:crypto'
import { now } from '../identity/common.js'
import { fail, invalid, string } from './contract.js'
import { invitationQuota, invitationTtl } from './invitation-input.js'

const batchSize = 64

async function readInvitations(redis, keys) {
  if (keys.length === 1) return [await redis.hgetall(keys[0])]
  const replies = await redis.pipeline(keys.map(key => ['hgetall', key])).exec()
  if (replies?.length !== keys.length) throw new Error('Incomplete invitation batch')
  return replies.map(([error, data]) => {
    if (error) throw error
    return data
  })
}

export async function invitations(ctx) {
  let cursor = '0'
  const seen = new Set()
  do {
    const [next, rows] = await ctx.redis.scan(cursor, 'MATCH', 'invite:*', 'COUNT', 100)
    cursor = next
    for (const key of rows) seen.add(key)
  } while (cursor !== '0')

  const keys = [...seen]
  const results = []
  const at = now()
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize)
    const hashes = await readInvitations(ctx.redis, batch)
    for (const [index, data] of hashes.entries()) {
      if (data.quota == null) continue
      const expiresAt = +data.expiresAt || 0
      const remaining = +data.remaining || 0
      results.push({ code: batch[index].slice('invite:'.length), quota: +data.quota, remaining, expiresAt,
        creatorId: data.creatorId ?? '', creatorName: data.creatorName ?? '', note: data.note ?? '',
        createdAt: +data.createdAt || 0, status: expiresAt <= at ? 'expired' : remaining <= 0 ? 'used_up' : 'active' })
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export async function invite(ctx) {
  const { user, body } = ctx
  const quota = invitationQuota(body.quota)
  if (!quota) return invalid(ctx, '可注册人数必须为正整数')
  const createdAt = now()
  const ttl = invitationTtl(body.expiresIn, createdAt)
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
