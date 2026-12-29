import { randomBytes } from 'node:crypto'
import { requireCredentials } from '../identity/auth.js'
import { forwardSharedWrite, proxyLifecycle } from '../identity/provider.js'
import { isInvitation, managementPermission, sharedWrite, usesRouteIam } from '../identity/route-policy.js'
import { fail, string } from './contract.js'

function roleEvidence(ctx) {
  const headers = ctx.req.headers
  const supplied = string(headers['x-identity-iam-role-write-correlation']).trim()
  const proxy = headers['x-identity-iam-role-write-proxy'] != null
  const prefix = 'X-Identity-IAM-Role-Write'
  ctx.header(prefix, proxy ? 'legacy-upstream' : 'legacy-direct')
  ctx.header(prefix + '-Decision', proxy ? 'identity_legacy_proxy_upstream' : 'legacy_api_direct')
  ctx.header(prefix + '-Correlation', /^[A-Za-z0-9._:-]{8,128}$/.test(supplied) ? supplied : randomBytes(16).toString('hex'))
  ctx.header(prefix + '-Route', '/api/v1/plugin-user/change-role')
  ctx.header(prefix + '-Entry', proxy ? 'identity-legacy-proxy' : 'legacy-direct')
}

function organizationEvidence(ctx) {
  if (!ctx.probeEvidence) return
  ctx.header('X-Identity-IAM-AuthZ-Probe-Evidence', ctx.probeEvidence)
  ctx.header('Cache-Control', 'no-store, private')
  ctx.header('Pragma', 'no-cache')
  return { iamAuthzProbeEvidence: ctx.probeEvidence }
}

// Route guards run first. Keep credential checks and local permission checks
// ahead of delegation, with a single possible writer for each request.
async function dispatch(ctx, local) {
  const { route } = ctx
  const delegated = sharedWrite(ctx)
  if (route === 'v1/plugin-user/change-role' && !delegated) roleEvidence(ctx)
  if (route === 'v1/plugin-user/update-user' &&
      ['email', 'password'].some(key => Object.hasOwn(ctx.body, key))) requireCredentials(ctx)

  const allowed = await ctx.authorize(managementPermission(ctx))
  const evidence = route.startsWith('v1/organization/') ? organizationEvidence(ctx) : undefined
  if (!allowed) return fail(ctx, 403, 2003, '没有权限执行此操作', evidence)
  if (delegated) return forwardSharedWrite(ctx)
  if (isInvitation(route)) {
    const response = await proxyLifecycle(ctx, 'invitation', '/' + route)
    if (response != null) return response
  }
  return local(ctx)
}

export function managementRoutes(handlers) {
  const routes = {}
  for (const [route, local] of Object.entries(handlers)) {
    if (!usesRouteIam(route)) throw new Error('Missing management policy for ' + route)
    routes[route] = ctx => {
      if (ctx.route !== route) throw new Error('Mismatched management route')
      return dispatch(ctx, local)
    }
  }
  return routes
}
