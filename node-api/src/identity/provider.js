import { Agent } from 'undici'
import { enabled } from './common.js'

export const useIdentity = ctx => ctx.env.AUTH_PROVIDER?.trim().toLowerCase() === 'identity'
export const canFallback = ctx => enabled(ctx.env.IDENTITY_AUTH_LEGACY_REFRESH_FALLBACK, true)
export const iamSecret = env => env.IDENTITY_IAM_INTERNAL_API_TOKEN?.trim() || env.IDENTITY_INTERNAL_API_TOKEN?.trim()
export const accountSecret = env => env.IDENTITY_ACCOUNT_INTERNAL_TOKEN || env.IDENTITY_INTERNAL_API_TOKEN

function timeoutMs(value, fallback, min, max) {
  const input = String(value ?? '').trim()
  if (!/^[+-]?(?:0|[1-9]\d*)$/.test(input) || !Number.isSafeInteger(Number(input))) return fallback
  return Math.max(min, Math.min(max, Number(input)))
}

export async function request(ctx, path, payload, { method = 'POST', internal, authorization } = {}) {
  const { env, req } = ctx
  const base = env.IDENTITY_AUTH_BASE_URL?.trim().replace(/\/+$/, '')
  if (!base) ctx.error(500, 'IDENTITY_AUTH_BASE_URL is required when AUTH_PROVIDER=identity.')
  const headers = { accept: 'application/json', 'content-type': 'application/json' }
  if (authorization) headers.authorization = authorization
  if (internal) headers['X-Identity-Internal-Token'] = internal
  if (ctx.ip) headers['X-Forwarded-For'] = ctx.ip
  if (req.headers['user-agent']) headers['User-Agent'] = req.headers['user-agent']
  const timeout = timeoutMs(env.IDENTITY_AUTH_TIMEOUT_MS, 1500, 100, 10000)
  const connectTimeout = timeoutMs(env.IDENTITY_AUTH_CONNECT_TIMEOUT_MS, 300, 50, 5000)
  const dispatcher = new Agent({ connectTimeout })
  let status, text
  try {
    const res = await fetch(base + path, {
      method, headers, dispatcher, redirect: 'manual', signal: AbortSignal.timeout(timeout),
      body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(payload),
    })
    status = res.status
    text = await res.text()
  } catch {
    ctx.error(503, 'Identity provider is unavailable.')
  } finally {
    await dispatcher.close()
  }
  let data
  try { data = JSON.parse(text) } catch {}
  if (!data || typeof data !== 'object') ctx.error(500, 'Identity provider response is not valid JSON.')
  return { status, data }
}

export async function providerAuth(ctx, action, body) {
  const issue = action === 'issue-user-token'
  const internal = issue && (ctx.env.IDENTITY_TOKEN_ISSUANCE_INTERNAL_API_TOKEN || accountSecret(ctx.env))
  if (issue && !internal) ctx.error(500, 'IDENTITY_INTERNAL_API_TOKEN is required for identity user token issuance.')
  const { status, data } = await request(ctx, (issue ? '/internal/auth/' : '/v1/auth/') + action, body, { internal })
  // Returning null is reserved for an explicit SN rejection. Never retry as a legacy user.
  if (status >= 400 && String(data.code).startsWith('DEVICE_SN_')) return null
  if (status >= 500) ctx.error(500, 'Identity provider server error.')
  if (status === 401) ctx.error(401, data.message ?? 'Identity provider rejected the request.')
  if (status >= 400) ctx.error(400, data.message ?? 'Identity provider request failed.')
  if (action === 'logout') return Boolean(data.revoked ?? true)
  if (!data.token || typeof data.token !== 'object') ctx.error(500, 'Identity provider response is missing token.')
  return data.token
}

export async function proxyLifecycle(ctx, scope, path) {
  const { env, req } = ctx
  if (req.headers['x-identity-lifecycle-proxy'] != null || env.IDENTITY_ACCOUNT_LIFECYCLE_PROVIDER?.toLowerCase() !== 'identity' ||
      !enabled(env.IDENTITY_ACCOUNT_LIFECYCLE_ENABLED) || !enabled(env['IDENTITY_ACCOUNT_' + scope.toUpperCase() + '_ENABLED'])) return
  const fallback = enabled(env.IDENTITY_ACCOUNT_LIFECYCLE_FALLBACK, true)
  try {
    const { data, status } = await request(ctx, path + new URL(req.url, 'http://localhost').search, ctx.body,
      { method: req.method, authorization: req.headers.authorization })
    if (fallback && (status >= 500 || ['ACCOUNT_LIFECYCLE_DISABLED', 'ACCOUNT_LIFECYCLE_SCOPE_DISABLED',
      'ACCOUNT_LIFECYCLE_MODE_DISABLED', 'ACCOUNT_LIFECYCLE_LEGACY_API_NOT_CONFIGURED'].includes(data.code))) return
    ctx.status(status)
    return data
  } catch (err) {
    if (!fallback) throw err
  }
}

export async function auditLogin(ctx, user, username, sessionId) {
  const { env } = ctx
  if (!enabled(env.IDENTITY_LOGIN_AUDIT_ENABLED)) return
  const url = env.IDENTITY_LOGIN_AUDIT_URL?.replace(/\/+$/, '')
  const secret = env.IDENTITY_LOGIN_AUDIT_TOKEN
  if (!url || !secret) return
  try {
    const res = await fetch(url.endsWith('/internal/login-events') ? url : url + '/internal/login-events', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.max(20, Math.min(2000, +env.IDENTITY_LOGIN_AUDIT_TIMEOUT_MS || 150))),
      headers: { 'Content-Type': 'application/json', 'X-Identity-Internal-Token': secret },
      body: JSON.stringify({
        eventKey: 'legacy-login:' + user.id + ':' + sessionId, legacyUserId: +user.id, username,
        eventType: 'login', success: true, occurredAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
        ipAddress: ctx.ip, userAgent: ctx.req.headers['user-agent'] ?? null,
        source: 'legacy-backend', traceId: sessionId, metadata: { provider: 'password' },
      }),
    })
    await res.body?.cancel()
    if (!res.ok) throw new Error()
  } catch {
    console.warn('identity.loginAudit: login event unavailable')
  }
}

export const shadowEnabled = env => enabled(env.IDENTITY_IAM_SHADOW_COMPARE) ||
  env.IDENTITY_IAM_PROVIDER?.trim().toLowerCase() === 'identity-shadow'

export async function shadow(ctx, path, input) {
  const internal = iamSecret(ctx.env)
  if (!shadowEnabled(ctx.env) || !internal) return null
  const { data, status } = await request(ctx, '/internal/iam/' + path, input, { internal, method: input ? 'POST' : 'GET' })
  return status < 400 && data.data && typeof data.data === 'object' ? data.data : null
}
