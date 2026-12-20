export const subtitlesEnabled = env =>
  env.ENABLE_DEV_SUBTITLE_RESOURCES === '1' && ['local', 'cos'].includes(env.FILE_STORAGE_DRIVER || 'cos')

export async function requireManagement(ctx) {
  const { user, db } = ctx
  if (!user) ctx.error(401, '')
  // Check direct RBAC assignments. Role inheritance and route permissions alone
  // do not authorize subtitle management. Device sessions have no such access.
  const auth = user.authContext ?? ctx.authContext ?? {}
  if (!subtitlesEnabled(ctx.env) || Number(user.status) !== 10 || auth.auth_method === 'device_sn' ||
      auth.device_sn_id != null || !await db.one(
        "SELECT 1 FROM auth_assignment a JOIN auth_item i ON i.name=a.item_name WHERE i.type=1 AND a.user_id=? AND i.name IN ('admin','root') LIMIT 1",
        [String(user.id)])) {
    ctx.error(403, '仅管理员和超级管理员可以管理字幕资源。')
  }
}
