// Legacy management inputs and error envelopes are shared by the local handlers.
export const string = value => typeof value === 'string' ? value : ''
export const integer = value => ['string', 'number'].includes(typeof value) ? Number.parseInt(value, 10) || 0 : 0

export function fail(ctx, status, code, message, extra = {}) {
  ctx.status(status)
  return { code, message, ...extra }
}
export const invalid = (ctx, msg) => fail(ctx, 400, 4001, msg)
export const missing = ctx => fail(ctx, 404, 4004, '用户不存在')
