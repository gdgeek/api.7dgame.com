import { randomInt } from 'node:crypto'
import { authRoutes, currentVersion, loginForDevBinding, userFromToken } from './auth.js'
import { digest, isId, secretMatches, throttle } from './common.js'
import { iamSecret, request, sharedWritePhase, useIdentity } from './provider.js'
import { devBindingEnabled, usesOwnerGuard } from './wechat-history.js'

export { devBindingEnabled }

const identifier = /^[A-Za-z0-9_-]{16,128}$/
const missing = err => err.code === 'ER_NO_SUCH_TABLE'
const reject = ctx => ctx.error(409, '未能绑定，请使用原账号登录。')
const validUsername = name => typeof name === 'string' && name === name.trim() &&
  name.length > 0 && [...name].length <= 255 && !/[\p{Cc}\p{Cf}]/u.test(name)
const proof = (key, value) => digest(JSON.stringify([key, value]))

export async function bindingRequest(ctx) {
  const { username, register } = ctx.body
  if (register !== undefined && register !== true) ctx.error(400, '请明确选择注册方式')
  if (register) registrationAuthority(ctx)
  if (!validUsername(username)) ctx.error(400, '请输入原账号')
  try { await ctx.db.query('SELECT user_id,subject_hash,union_hash FROM wechat_mini_dev_binding LIMIT 0') }
  catch (err) {
    if (!missing(err)) throw err
    ctx.error(403, '开发站未启用微信绑定')
  }
  const chars = [...username]
  const ends = chars[0] + chars.at(-1)
  const accountHint = chars.length >= 3 && /^[a-zA-Z0-9_.\-\u4e00-\u9fff]{2}$/.test(ends)
    ? chars[0] + '***' + chars.at(-1) : '***'
  return { purpose: 'bind', ...(register ? { register } : {}), accountHint, accountHash: digest(username) }
}

function subjects(env, { openid, unionid }) {
  if (typeof openid !== 'string' || !identifier.test(openid) ||
    (unionid !== undefined && (typeof unionid !== 'string' || !identifier.test(unionid)))) return
  // An explicit grant uses the mini-program identity, never an official OpenID.
  return {
    subject: digest(JSON.stringify([env.WECHAT_MINI_APP_ID, openid])),
    union: unionid ? digest(unionid.toLowerCase()) : null,
    exact: unionid ? digest(unionid) : null,
  }
}

// Legacy scans can repeat. Require one active profile and at least one
// owned scan, all byte-identical to the official OpenID. Unclaimed scan
// events prove nothing. Any different owner or identifier blocks the link.
async function legacyOwner(db, row, suffix, guarded, evidence) {
  const profiles = await db.query(
    'SELECT id,status,SHA2(wx_openid,256) AS exact_hash FROM user WHERE SHA2(LOWER(TRIM(wx_openid)),256)=? LIMIT 2' + suffix,
    [row.open_hash])
  const profile = profiles[0]
  if (profiles.length !== 1 || !isId(profile.id) || +profile.id === +row.user_id ||
      +profile.status !== 10 || profile.exact_hash !== row.exact_open_hash) return
  const uid = profile.id
  if (await db.one('SELECT 1 FROM wechat WHERE user_id=? LIMIT 1' + suffix, [uid])) return
  if (guarded) return evidence && +evidence.user_id === +uid ? uid : undefined
  if (!await db.one('SELECT 1 FROM wx WHERE user_id=? AND SHA2(wx_openid,256)=? LIMIT 1' + suffix,
    [uid,row.exact_open_hash])) return
  if (await db.one(
    'SELECT 1 FROM wx WHERE (SHA2(LOWER(TRIM(wx_openid)),256)=? ' +
    'AND (user_id<>? OR SHA2(wx_openid,256)<>?)) ' +
    'OR (user_id=? AND SHA2(wx_openid,256)<>?) LIMIT 1' + suffix,
    [row.open_hash,uid,row.exact_open_hash,uid,row.exact_open_hash])) return
  return uid
}

// A public-account scan can leave a row without creating a user. Treat it as
// unowned only after an exact match and the same checks as the Identity writer.
// This is not sufficient evidence for sign-in. No legacy row is ever claimed.
async function accountHistory(db, env, { subject, union, exact }, uid = null, lock = false) {
  const suffix = lock ? ' FOR UPDATE' : ''
  const guarded = await usesOwnerGuard(db, env)
  // Reserved subjects may only revalidate the original, live explicit grant.
  // A guard can veto a lookup but cannot issue a grant or choose its owner.
  const guards = guarded ? await db.query(
    'SELECT user_id,open_hash,exact_open_hash,subject_hash,union_hash FROM wechat_dev_owner_guard ' +
    'WHERE user_id=? OR subject_hash=? OR union_hash=? LIMIT 2' + suffix, [uid,subject,union]) : []
  const evidence = guards[0]
  if (evidence && (guards.length !== 1 || !uid || +evidence.user_id !== +uid ||
      evidence.subject_hash !== subject || evidence.union_hash !== union)) return 'conflict'
  const owned = uid ? await db.query('SELECT id FROM wechat WHERE user_id=? LIMIT 2' + suffix, [uid]) : []
  // A missing UnionID mapping cannot turn an older, documented owner
  // into a blank account after the official row changes or disappears.
  const absent = async () => {
    if (owned.length || evidence) return 'conflict'
    if (!guarded && uid && await db.one(
      'SELECT 1 FROM user u JOIN wx x ON x.user_id=u.id AND x.wx_openid=u.wx_openid WHERE u.id=? LIMIT 1' + suffix,
      [uid])) return 'conflict'
    return 'none'
  }
  if (!union) return absent()
  const rows = await db.query(
    `SELECT id,user_id,SHA2(unionid,256) AS exact_hash,SHA2(openid,256) AS exact_open_hash,
            SHA2(LOWER(TRIM(openid)),256) AS open_hash,
            (CHAR_LENGTH(openid)>0 AND openid NOT REGEXP '[[:space:]]'
             AND unionid NOT REGEXP '[[:space:]]') AS valid_ids
       FROM wechat WHERE SHA2(LOWER(TRIM(unionid)),256)=? LIMIT 2` + suffix,
    [union])
  if (!rows.length) return absent()
  const row = rows[0]
  if (rows.length !== 1 || !isId(row.id) ||
      row.valid_ids !== 1 || !row.open_hash || row.exact_hash !== exact) return 'conflict'
  const open = row.open_hash
  if (evidence && (evidence.open_hash !== open || evidence.exact_open_hash !== row.exact_open_hash ||
      row.user_id === null)) return 'conflict'
  if (guarded && !evidence && await db.one(
    'SELECT 1 FROM wechat_dev_owner_guard WHERE open_hash=? LIMIT 1' + suffix, [open])) return 'conflict'
  if (await db.one('SELECT 1 FROM wechat WHERE SHA2(LOWER(TRIM(openid)),256)=? AND id<>? LIMIT 1' + suffix, [open,row.id])) return 'conflict'
  if (row.user_id !== null) {
    if (!isId(row.user_id)) return 'conflict'
    const owners = uid && +uid === +row.user_id ? owned :
      await db.query('SELECT id FROM wechat WHERE user_id=? LIMIT 2' + suffix, [row.user_id])
    if (owners.length !== 1 || owners[0].id !== row.id ||
        !await db.one('SELECT id FROM user WHERE id=? AND status=10' + suffix, [row.user_id])) return 'conflict'
    const legacyId = await legacyOwner(db, row, suffix, guarded, evidence)
    if (evidence && +row.user_id === +uid && !await db.one(
      'SELECT 1 FROM user WHERE id=? AND SHA2(wx_openid,256)=?' + suffix, [uid,row.exact_open_hash])) return 'conflict'
    if (uid && +uid !== +row.user_id && (!legacyId || +uid !== +legacyId)) return 'conflict'
    // Tie approval to both owners without storing or disclosing either ID.
    // Recheck under lock at submission and again before issuing a later login.
    const proofParts = [row.id,row.user_id,row.exact_open_hash,exact]
    if (legacyId) proofParts.push('legacy',legacyId)
    return { ownerId: row.user_id, legacyId, ownerProof: digest(JSON.stringify(proofParts)) }
  }
  if (owned.length || (!guarded && await db.one(
    'SELECT 1 FROM wx WHERE SHA2(LOWER(TRIM(wx_openid)),256)=? AND user_id IS NOT NULL LIMIT 1' + suffix, [open])) ||
      await db.one('SELECT 1 FROM user WHERE SHA2(LOWER(TRIM(wx_openid)),256)=? LIMIT 1' + suffix, [open])) return 'conflict'
  try {
    if (await db.one('SELECT 1 FROM auth_identities WHERE SHA2(LOWER(TRIM(openid)),256)=? ' +
      'OR SHA2(LOWER(TRIM(unionid)),256)=? LIMIT 1' + suffix, [open,union])) return 'conflict'
  } catch (err) {
    // Only the optional legacy auth schema can be absent.
    if (!missing(err)) throw err
  }
  return 'scan'
}

export async function approveBinding(ctx, key, record, identity, commit) {
  const subject = subjects(ctx.env, identity)
  if (!subject) return await commit({ ...record, status: 'fallback' }) ? { status: 'fallback' } : { status: 'expired' }
  let bindingCode
  do { bindingCode = String(randomInt(1_000_000)).padStart(6, '0') }
  while (bindingCode === record.checkNumber)
  // Only the approving phone sees this second code. Scanning somebody
  // else's QR or possessing the web polling key alone cannot bind an account.
  const next = { ...record, ...subject, status: 'binding', codeHash: proof(key, bindingCode) }
  return await commit(next) ? { status: 'binding', bindingCode } : { status: 'expired' }
}

// Return undefined only when no explicit grant exists, allowing the original
// official-account lookup. A conflicting grant must stop resolution.
export async function devBinding(ctx, identity, previous) {
  const subject = previous ? { subject: previous.subject, union: previous.union, exact: previous.exact } : subjects(ctx.env, identity)
  if (!subject) return
  let rows
  try {
    rows = await ctx.db.query(
      'SELECT user_id,subject_hash,union_hash FROM wechat_mini_dev_binding WHERE subject_hash=? OR union_hash=? LIMIT 2',
      [subject.subject, subject.union])
  } catch (err) {
    if (missing(err)) return
    throw err
  }
  if (!rows.length) {
    if (await usesOwnerGuard(ctx.db, ctx.env) && await ctx.db.one(
      'SELECT 1 FROM wechat_dev_owner_guard WHERE subject_hash=? OR union_hash=? LIMIT 1',
      [subject.subject, subject.union])) return null
    return
  }
  const row = rows[0], uid = +row.user_id
  if (rows.length !== 1 || row.subject_hash !== subject.subject || !isId(uid) ||
      (row.union_hash && row.union_hash !== subject.union) ||
      !await ctx.db.one('SELECT id FROM user WHERE id=? AND status=10', [uid])) return null
  const history = await accountHistory(ctx.db, ctx.env, subject, uid)
  if (history === 'conflict' || (history.ownerProof && !row.union_hash) ||
      (previous && previous.ownerProof !== history.ownerProof)) return null
  return { uid, ...subject, ...(history.ownerProof ? { ownerProof: history.ownerProof } : {}) }
}

function registrationAuthority(ctx) {
  const internal = iamSecret(ctx.env)
  if (!internal || !useIdentity(ctx) || sharedWritePhase(ctx.env) !== 'access') ctx.error(503, '注册暂不可用')
  return internal
}

// Registration is an explicit, separate operation. Only Identity can
// create a shared account, assign the ordinary user role and bind atomically.
async function register(ctx, record, username, password) {
  const internal = registrationAuthority(ctx)
  const blocked = await throttle(ctx, 'rate_limit:wechat-mini:register:' + ctx.ip, 5, 900)
  if (blocked) return blocked
  const history = await accountHistory(ctx.db, ctx.env, record)
  if (record.ownerProof || history === 'conflict' || history.ownerProof) reject(ctx)
  const { data, status } = await request(ctx, '/internal/account/mini-dev-register', {
    username, password, subjectHash: record.subject, unionHash: record.union,
    ...(history === 'scan' ? { unionExactHash: record.exact } : {}),
  }, { internal, timeout: 12000 })
  if (status === 409 || status === 400) ctx.error(status, '注册未完成，请检查账号、密码和绑定状态。')
  if (![200, 201].includes(status) || data.success !== true || !isId(data.uid) ||
    !data.token?.accessToken || !data.token.refreshToken || !data.token.expires) {
    ctx.error(503, '未能确认注册结果，请尝试密码登录。')
  }
  const { accessToken, refreshToken, expires } = data.token
  try {
    const user = await userFromToken(ctx, accessToken)
    const binding = await devBinding(ctx, null, record)
    if (!user || user.authContext || +user.status !== 10 || user.username !== username ||
      +user.id !== +data.uid || binding?.uid !== +user.id) reject(ctx)
    return { status: 'confirmed', token: { accessToken, refreshToken, expires } }
  } catch (err) {
    await authRoutes['v1/auth/logout']({ ...ctx, body: { refreshToken } })
    throw err
  }
}

// A trial login can offer the two choices only after the original phone
// explicitly approved that intent. Keep only opaque identity hashes and
// the original browser pairing until the existing three-minute deadline.
export async function offerAccountChoice(ctx, record, identity, commit) {
  const subject = subjects(ctx.env, identity)
  const history = subject ? await accountHistory(ctx.db, ctx.env, subject) : 'conflict'
  let reason = subject ? 'history_conflict' : 'invalid_identifier'
  if (history !== 'conflict') {
    try {
      // The target might already have a different mini identity. Do not
      // request a password when the unique user constraint cannot be met.
      if (await ctx.db.one('SELECT user_id FROM wechat_mini_dev_binding WHERE user_id=? OR subject_hash=? OR union_hash=? LIMIT 1',
        [history.ownerId ?? null, subject.subject, subject.union])) {
        console.info('mini.trial grant_conflict')
        return { status: await commit({ ...record, status: 'fallback' }) ? 'fallback' : 'expired' }
      }
      const next = { origin: record.origin, browser: record.browser, linkOnMiss: true, ...subject,
        ...(history.ownerProof ? { ownerProof: history.ownerProof } : {}), status: 'unbound' }
      if (!await commit(next)) return { status: 'expired' }
      console.info(history.ownerProof ? 'mini.trial owner_password' : 'mini.trial account_choice')
      return { status: 'unbound' }
    } catch (err) {
      if (!missing(err)) throw err
      reason = 'table_unavailable'
    }
  }
  console.info('mini.trial ' + reason)
  return { status: await commit({ ...record, status: 'fallback' }) ? 'fallback' : 'expired' }
}

async function submitChoice(ctx, key, record, commit) {
  if (record.status !== 'unbound' || !record.subject) return { status: 'expired' }
  const { linkOnMiss, approved, username, password, register: signup, bindingCode, purpose } = ctx.body
  if (approved !== true || linkOnMiss !== true || purpose !== undefined || bindingCode !== undefined ||
      (signup !== undefined && signup !== true) || !validUsername(username) ||
      typeof password !== 'string' || !password || password.length > 1024) ctx.error(400, '请确认账号和密码')

  // Reserve before asking Identity to perform any work. Bad credentials
  // may be corrected within the same scan. Never retry ambiguous writes.
  const locked = { ...record, status: 'submitting', attempt: (record.attempt || 0) + 1 }
  const expected = JSON.stringify(locked)
  if (!await commit(locked)) return { status: 'expired' }
  let retry = false
  try {
    const limited = await throttle(ctx, 'rate_limit:wechat-mini:choice:' + key, 5, 180)
    const result = limited || (signup
      ? await register(ctx, record, username, password)
      : await link(ctx, record, username, password))
    // Only pre-write limiters return this envelope. Keep the original
    // deadline and both rate windows intact when the request was refused.
    retry = result?.error?.code === 'RATE_LIMIT_EXCEEDED'
    return result
  } catch (err) {
    retry = [400, 401, 409].includes(err.status)
    if (!signup && [400, 401].includes(err.status)) ctx.error(401, '账号或密码不正确')
    throw err
  } finally {
    // The claimed state is already terminal even when cleanup is unavailable.
    // Never let a Redis cleanup error hide a successful session from its owner.
    await commit(retry ? { ...locked, status: 'unbound' } : undefined, expected).catch(() => {})
  }
}

export async function finishBinding(ctx, key, record, commit) {
  if (record.linkOnMiss) return submitChoice(ctx, key, record, commit)
  if (ctx.body.linkOnMiss !== undefined) return { status: 'expired' }
  // A legacy dedicated binding QR still needs its one-time phone code.
  if (record.purpose !== 'bind' || record.status !== 'binding' || !await commit()) return { status: 'expired' }
  const { username, password, approved, bindingCode } = ctx.body
  if (ctx.body.register !== record.register || approved !== true || !validUsername(username) || !secretMatches(record.accountHash, digest(username)) ||
    typeof password !== 'string' || !password || password.length > 1024 ||
    typeof bindingCode !== 'string' || !/^\d{6}$/.test(bindingCode) ||
    !secretMatches(record.codeHash, proof(key, bindingCode))) reject(ctx)

  if (record.register === true) return register(ctx, record, username, password)
  return link(ctx, record, username, password)
}

async function link(ctx, record, username, password) {
  // Use the existing login handler with its shared rate limit and authoritative
  // Identity provider. Never send any of the mini-program proofs to Identity.
  const login = record.linkOnMiss && devBindingEnabled(ctx.env) ? loginForDevBinding : authRoutes['v1/auth/login']
  const result = await login({ ...ctx, body: { username, password } })
  const token = result?.token
  if (!token) return result // throttled
  try {
    const user = await userFromToken(ctx, token.accessToken)
    if (!user || user.authContext || +user.status !== 10 || !user.username ||
        (!record.linkOnMiss && user.username !== username) || !token.refreshToken || !token.expires) reject(ctx)
    await ctx.db.transaction(async db => {
      // Use the same name comparison as password login. Also require the
      // verified ID and exact, unchanged stored name inside the transaction.
      const row = await db.one('SELECT username,status FROM user WHERE id=? AND username=? FOR UPDATE', [user.id, username])
      if (!row || +row.status !== 10 || row.username !== user.username ||
          (sharedWritePhase(ctx.env) !== 'off' && user.sessionVersion !== await currentVersion(ctx, user.id))) reject(ctx)
      // Report a different account only after rechecking the exact same
      // active owner as at approval. Never return that owner's identity.
      const history = await accountHistory(db, ctx.env, record, record.ownerProof ? null : user.id, true)
      if (history === 'conflict' || history.ownerProof !== record.ownerProof) {
        console.info('mini.trial binding_history_conflict')
        reject(ctx)
      }
      const verifiedLegacy = record.linkOnMiss === true && devBindingEnabled(ctx.env) &&
        history.legacyId && +history.legacyId === +user.id
      if (record.ownerProof && +history.ownerId !== +user.id && !verifiedLegacy) {
        console.info('mini.trial owner_mismatch')
        ctx.error(409, '请使用此微信原关联的开发站账号。', { error: { code: 'MINI_OWNER_MISMATCH' } })
      }
      // Unique indexes enforce one user per identity across both API nodes.
      // No UPDATE, replacement or write to an existing identity is allowed.
      await db.query('INSERT INTO wechat_mini_dev_binding (user_id,subject_hash,union_hash) VALUES (?,?,?)',
        [user.id, record.subject, record.union])
    })
    return { status: 'confirmed', token }
  } catch (err) {
    if (token.refreshToken) {
      await authRoutes['v1/auth/logout']({ ...ctx, body: { refreshToken: token.refreshToken } })
    }
    if (err.code === 'ER_DUP_ENTRY' || missing(err)) reject(ctx)
    throw err
  }
}
