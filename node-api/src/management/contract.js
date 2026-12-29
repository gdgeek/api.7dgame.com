// Legacy management inputs and error envelopes are shared by the local handlers.
export const string = value => typeof value === 'string' ? value : ''
export const integer = value => ['string', 'number'].includes(typeof value) ? Number.parseInt(value, 10) || 0 : 0

// Status is a two-state command, not a numeric filter. Missing means use
// the default on creation and leave the current state untouched on update.
export const validStatus = value => value === undefined || value === 0 || value === 10 || value === '0' || value === '10'

export function fail(ctx, status, code, message, extra = {}) {
  ctx.status(status)
  return { code, message, ...extra }
}
export const invalid = (ctx, msg) => fail(ctx, 400, 4001, msg)
export const missing = ctx => fail(ctx, 404, 4004, '用户不存在')
export const stale = ctx => fail(ctx, 409, 4090, '账号权限或组织已变更，请刷新后重试')
