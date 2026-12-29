// The key is the resolved action, never the HTTP path, a request header or a body field.
// A named permission opts into route IAM. Other writers keep their own checks.
const invitations = 'user-management.manage-invitations'
const policies = new Map([
  ['v1/user/update', { write:'accounts' }],
  ['v1/person/update', { write:'accounts' }],
  ['v1/person/delete', { write:'accounts' }],
  ['v1/plugin-campus/password', { write:'accounts' }],
  ['v1/person/auth', { write:'access' }],

  ['v1/plugin-user/users', { read:true, permission:query =>
    userDetail(query) ? 'user-management.view-user' : 'user-management.list-users' }],
  ['v1/plugin-user/create-user', { write:'accounts', permission:'user-management.create-user' }],
  ['v1/plugin-user/batch-create-users', { write:'accounts', permission:'user-management.create-user' }],
  ['v1/plugin-user/update-user', { write:'accounts', permission:'user-management.update-user' }],
  ['v1/plugin-user/delete-user', { write:'accounts', permission:'user-management.delete-user' }],
  ['v1/plugin-user/change-role', { write:'access', permission:'user-management.change-role' }],
  ['v1/plugin-user/invitations', { read:true, permission:invitations, invitation:true }],
  ['v1/plugin-user/invitation-records', { read:true, permission:invitations, invitation:true }],
  ['v1/plugin-user/create-invitation', { write:'accounts', permission:invitations, invitation:true }],
  ['v1/plugin-user/delete-invitation', { write:'accounts', permission:invitations, invitation:true }],

  ['v1/organization/list', { read:true, permission:'organization.list' }],
  ['v1/organization/create', { write:'access', permission:'organization.create' }],
  ['v1/organization/update', { write:'access', permission:'organization.update' }],
  ['v1/organization/bind-user', { write:'access', permission:'organization.bind-user' }],
  ['v1/organization/unbind-user', { write:'access', permission:'organization.bind-user' }],
])

export function sharedWritePhase(env) {
  const phase = env?.IDENTITY_SHARED_WRITE_PHASE?.trim().toLowerCase() || 'off'
  if (!['off', 'accounts', 'access'].includes(phase)) throw new Error('Invalid IDENTITY_SHARED_WRITE_PHASE.')
  return phase
}

export function sharedWrite({ route, env }) {
  const phase = sharedWritePhase(env)
  const write = policies.get(route)?.write
  return phase !== 'off' && (write === 'accounts' || (phase === 'access' && write === 'access'))
}

export const sharedRead = ({ route, env }) => policies.get(route)?.read === true && sharedWritePhase(env) === 'access'
export const usesRouteIam = route => Boolean(policies.get(route)?.permission)

// Use the same selector for authorization and lookup, including Yii's id=0 list alias.
export const userDetail = query => Boolean(query.id && query.id !== '0')

export function managementPermission({ route, query }) {
  const permission = policies.get(route)?.permission
  if (!permission) throw new Error('Missing management permission for ' + route)
  return typeof permission === 'function' ? permission(query) : permission
}

export const isInvitation = route => policies.get(route)?.invitation === true
export const invitationRead = route => isInvitation(route) && policies.get(route).read === true
