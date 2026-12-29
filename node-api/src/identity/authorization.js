import { digest, enabled } from './common.js'
import { sharedRead, sharedWrite, usesRouteIam } from './route-policy.js'

// Only a verified Identity decision can replace the local named grant. A
// legacy decision (including fallback) still depends on the current grant.
const identityGrant = Symbol('identityGrant')
export function localWriteGrants(ctx, route, permission) {
  if (!enabled(ctx.env?.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED)) return ['/' + route, permission]
  return ctx[identityGrant] === permission ? [] : [permission]
}

export const probe = ({ req, query, route }) => route === 'v1/organization/list' && req.method === 'GET' &&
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

// Missing evidence is a denial, not an outage. In particular it must never
// enter the transport fallback path or combine two sets of permissions.
function validDecision(result) {
  const { outcome, safety, evidence } = result ?? {}
  return ['allow','deny'].includes(outcome?.decision) &&
    ['legacy','identity','legacy-fallback','fail-closed'].includes(outcome.responseSource) &&
    ['none','p0','p1','info'].includes(evidence?.severity) &&
    typeof safety?.permissionUnionApplied === 'boolean'
}

function iamInput({ user, route, env }, permission, local) {
  const plugin = route.startsWith('v1/plugin-user/')
  const subject = { legacyUserId: Number(user.id) }
  if (user.username?.trim()) subject.username = user.username
  return {
    permission, resourceType: plugin ? 'plugin' : 'route', subject,
    legacyDecision: local ? 'allow' : 'deny', legacyPolicyVersion: env.IDENTITY_IAM_AUTHZ_LEGACY_POLICY_VERSION || 'legacy-rbac-v1',
    requestKey: plugin ? permission.replace(/^user-management\./, 'plugin-user.') : permission,
  }
}

export function createAuthorizer({ request, iamSecret }) {
  async function approveSharedRead(ctx, permission) {
    const internal = iamSecret(ctx.env)
    const authorization = ctx.req.headers.authorization
    if (!internal || !authorization) return false
    const { status, data } = await request(ctx, '/internal/shared-user/authorize',
      { action: ctx.route, permission }, { internal, authorization })
    return status === 200 && data.allowed === true
  }

  async function resolveIam(ctx, permission, local) {
    if (!usesRouteIam(ctx.route)) return false
    const input = iamInput(ctx, permission, local)
    let result
    try {
      const internal = iamSecret(ctx.env)
      if (!internal) return false
      const response = await request(ctx, '/internal/iam/authz/resolve', input, { internal })
      if (response.status !== 200) return false
      result = response.data.data
    } catch {
      return enabled(ctx.env.IDENTITY_IAM_AUTHZ_FALLBACK_ENABLED, true) && local
    }
    if (!validDecision(result)) return false
    if (probe(ctx)) ctx.probeEvidence = evidence(ctx.user, result)
    const { outcome, safety, evidence: proof } = result
    const allowed = outcome.decision === 'allow' && !outcome.failClosed && outcome.responseSource !== 'fail-closed' &&
      proof.severity !== 'p0' && !safety.permissionUnionApplied
    if (allowed && outcome.responseSource === 'identity') ctx[identityGrant] = permission
    return allowed
  }

  return async function authorize(ctx, permission) {
    delete ctx[identityGrant]
    const local = await ctx.can(permission)
    if (sharedRead(ctx)) return local ? approveSharedRead(ctx, permission) : false
    // Identity rechecks delegated writes inside the transaction.
    if (sharedWrite(ctx) || !enabled(ctx.env.IDENTITY_IAM_AUTHZ_ROUTE_INTEGRATION_ENABLED)) return local
    return resolveIam(ctx, permission, local)
  }
}
