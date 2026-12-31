import { authenticate, can } from './identity/index.js'
import { enabled } from './identity/common.js'
import { createAuthorizer, probe } from './identity/authorization.js'
import { sharedRead, sharedWrite, usesRouteIam } from './identity/route-policy.js'
import { request, iamSecret } from './identity/provider.js'

export const authorize = createAuthorizer({ request, iamSecret })

const open = new Set(['health/index', 'storage/file', 'swagger/index', 'swagger/json-schema', 'v1/domain/info',
  // Only the device endpoint authenticates with its own space-scoped credential.
  'v1/experience-space/runtime',
  'v1/system/deployment', 'v1/phototype/by-type', 'v1/token/index',
  // These retired guest handlers only return the mini-program registration notice.
  'v1/plugin-user/check-invitation', 'v1/plugin-user/register-send-code', 'v1/plugin-user/register',
  'v1/password/request-reset', 'v1/password/verify-code', 'v1/password/reset'])
const guardedByHandler = new Set(['v1/plugin/verify-token', 'v1/tools/user-linked-status',
  ...['properties','property-options','add-property','remove-property','property-usage','delete-property-globally',
    'global-property-options','by-property','by-property-scene','all','all-scene','organization','organization-scene']
    .map(action => 'v1/verse/' + action)])

export async function guard(ctx) {
  const { route } = ctx
  const [, controller, action] = route.split('/')
  ctx.can = permission => can(ctx, permission)
  ctx.authorize = permission => authorize(ctx, permission)
  // WeChat mini endpoints authenticate a short-lived scene in the handler.
  // The browser must additionally present its own key and exact issuing origin.
  if (open.has(route) || ['auth','wechat','internal-identity','task51-stage-b'].includes(controller)) return
  ctx.user = await authenticate(ctx)
  if (route === 'v1/subtitle/snapshot-file') return
  if (!ctx.user) {
    ctx.header('WWW-Authenticate','Bearer realm="api"')
    ctx.error(401,'Your request was made with invalid credentials.')
  }
  if (guardedByHandler.has(route) || ['user','plugin-sn','plugin-campus','subtitle','tencent-cloud'].includes(controller) ||
      (controller === 'email' && action !== 'test')) return
  if (controller === 'verse' && ['update','add-tag','remove-tag'].includes(action) && ctx.user.roles.includes('root')) return
  if (sharedRead(ctx) || sharedWrite(ctx)) {
    if (!await ctx.can('/' + route)) ctx.error(403,'您没有执行此操作的权限。')
    return
  }
  if (probe(ctx)) {
    ctx.probeEvidence = 'v1;binding=missing'
    return
  }
  if (enabled(ctx.env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED) && usesRouteIam(route)) return
  if (!await ctx.can(controller === 'system' ? 'root' : '/' + route)) ctx.error(403,'您没有执行此操作的权限。')
}
