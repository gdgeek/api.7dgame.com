import { registrationDisabled } from './identity/common.js'
import { managementRoutes } from './management/dispatch.js'
import { profile, users } from './management/queries.js'
import { batch, changeRole, create, remove, update } from './management/commands.js'
import { invitations, invite, records, revokeInvitation } from './management/invitations.js'

export const routes = {
  ...managementRoutes({
    'v1/plugin-user/users': users,
    'v1/plugin-user/create-user': create,
    'v1/plugin-user/batch-create-users': batch,
    'v1/plugin-user/update-user': update,
    'v1/plugin-user/delete-user': remove,
    'v1/plugin-user/change-role': changeRole,
    'v1/plugin-user/invitations': invitations,
    'v1/plugin-user/create-invitation': invite,
    'v1/plugin-user/delete-invitation': revokeInvitation,
    'v1/plugin-user/invitation-records': records,
  }),
  'v1/plugin-user/me': async ctx => profile(ctx.user, ctx.user.roles),
  'v1/plugin-user/check-invitation': registrationDisabled,
  'v1/plugin-user/register-send-code': registrationDisabled,
  'v1/plugin-user/register': registrationDisabled,
}
