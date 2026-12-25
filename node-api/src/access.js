import { authenticate, can } from './identity/index.js'
import { digest, enabled } from './identity/common.js'
import { request, iamSecret, sharedWrite, sharedWritePhase } from './identity/provider.js'

const open = new Set(['health/index', 'storage/file', 'swagger/index', 'swagger/json-schema', 'v1/domain/info',
  'v1/system/deployment', 'v1/phototype/by-type', 'v1/token/index',
  'v1/password/request-reset', 'v1/password/verify-code', 'v1/password/reset'])
const guardedByHandler = new Set(['v1/plugin/verify-token', 'v1/tools/user-linked-status',
  ...['properties','property-options','add-property','remove-property','property-usage','delete-property-globally',
    'global-property-options','by-property','by-property-scene','all','all-scene','organization','organization-scene']
    .map(action => 'v1/verse/' + action)])
const guestPlugin = ['check-invitation','register-send-code','register']
const integrated = ['users','create-user','batch-create-users','update-user','delete-user','change-role',
  'invitations','create-invitation','delete-invitation','invitation-records']
const sharedReads = new Set(['v1/plugin-user/users', 'v1/plugin-user/invitations',
  'v1/plugin-user/invitation-records', 'v1/organization/list'])
const sharedRead = ctx => sharedReads.has(ctx.route) && sharedWritePhase(ctx.env) === 'access'
const probe = ({ req, query, route }) => route === 'v1/organization/list' && req.method === 'GET' &&
  req.headers.origin?.toLowerCase() === 'https://d.dev.xrugc.com' && Object.keys(query).length === 1 &&
  query.iamAuthzProbe === 'wp3-subject-binding-v1'

function evidence(user, { selection: s = {}, outcome: o, evidence: e, safety }) {
  const value = (v, keys) => keys.split(' ').includes(v) ? v : 'invalid'
  const flag = b => typeof b === 'boolean' ? +b : 'invalid'
  const binding = !/^[a-f0-9]{16}$/.test(s.subjectHash) ? 'missing'
    : digest('legacy:' + user.id).slice(0,16) === s.subjectHash ? 'match' : 'mismatch'
  return ['v1','binding=' + binding,'configured=' + value(s.configuredMode,'legacy shadow identity-primary'),
    'rollout=' + value(s.rolloutMode,'off allowlist percentage full'),'source=' + o.responseSource,'decision=' + o.decision,
    'reason=' + value(s.reason,'legacy_mode shadow_mode subject_missing retained_legacy_subject rollout_off allowlist_subject_selected allowlist_subject_not_selected percentage_subject_selected percentage_subject_not_selected full_rollout'),
    'selected=' + flag(s.selectedForIdentityPrimary),'fallback=' + flag(o.fallbackUsed),'failClosed=' + flag(o.failClosed),
    'severity=' + e.severity,'classification=' + value(e.classification,'not_compared match legacy_deny_identity_allow legacy_allow_identity_deny identity_read_error identity_decision_missing identity_policy_version_missing'),
    'permissionUnion=' + flag(safety.permissionUnionApplied)].join(';')
}

// A remote permission may replace the local decision only for the two migrated
// controllers. Never merge grants, or apply IAM route decisions to ownership.
export async function authorize(ctx, permission) {
  const { env, user, route } = ctx
  const local = await ctx.can(permission)
  if (sharedRead(ctx)) {
    const internal = iamSecret(env)
    const authorization = ctx.req.headers.authorization
    if (!local || !internal || !authorization) return false
    const { status, data } = await request(ctx, '/internal/shared-user/authorize',
      { action: route, permission }, { internal, authorization })
    return status === 200 && data.allowed === true
  }
  if (sharedWrite(ctx)) return local // Identity repeats authorization in the write transaction.
  if (!enabled(env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED)) return local
  const plugin = route.startsWith('v1/plugin-user/')
  if (!plugin && !route.startsWith('v1/organization/')) return false
  const subject = { legacyUserId: Number(user.id) }
  if (user.username?.trim()) subject.username = user.username
  let result
  try {
    const internal = iamSecret(env)
    if (!internal) return false
    const response = await request(ctx, '/internal/iam/authz/resolve', {
      permission, resourceType: plugin ? 'plugin' : 'route', subject,
      legacyDecision: local ? 'allow' : 'deny', legacyPolicyVersion: env.IDENTITY_IAM_AUTHZ_LEGACY_POLICY_VERSION || 'legacy-rbac-v1',
      requestKey: plugin ? permission.replace(/^user-management\./, 'plugin-user.') : permission,
    }, { internal })
    if (response.status !== 200) return false
    result = response.data.data
  } catch {
    return enabled(env.IDENTITY_IAM_AUTHZ_FALLBACK_ENABLED, true) && local
  }
  const { outcome, safety, evidence: proof } = result ?? {}
  if (!['allow','deny'].includes(outcome?.decision) ||
      !['legacy','identity','legacy-fallback','fail-closed'].includes(outcome.responseSource) ||
      !['none','p0','p1','info'].includes(proof?.severity) || typeof safety?.permissionUnionApplied !== 'boolean') return false
  if (probe(ctx)) ctx.probeEvidence = evidence(user, result)
  return outcome.decision === 'allow' && !outcome.failClosed && outcome.responseSource !== 'fail-closed' &&
    proof.severity !== 'p0' && !safety.permissionUnionApplied
}

export async function guard(ctx) {
  const { route } = ctx
  const [, controller, action] = route.split('/')
  ctx.can = permission => can(ctx, permission)
  ctx.authorize = permission => authorize(ctx, permission)
  // WeChat mini endpoints authenticate a short-lived scene in the handler.
  // The browser must additionally present its own key and exact issuing origin.
  if (open.has(route) || ['auth','wechat','internal-identity','task51-stage-b'].includes(controller)) return
  // The controller's guest exception does not skip mdm's independent permission filter.
  if (controller === 'plugin-user' && guestPlugin.includes(action)) ctx.error(403,'需要登录')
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
  if (enabled(ctx.env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED) &&
      (controller === 'organization' || (controller === 'plugin-user' && integrated.includes(action)))) return
  if (!await ctx.can(controller === 'system' ? 'root' : '/' + route)) ctx.error(403,'您没有执行此操作的权限。')
}
