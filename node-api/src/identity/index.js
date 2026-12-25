import { taskRoutes } from './task51.js'
import { authRoutes } from './auth.js'
import { codeRoutes } from './codes.js'
import { lifecycleRoutes } from './lifecycle.js'
import { mailRoutes } from './mail.js'
import { userRoutes } from './users.js'
import { miniLoginRoutes } from './mini-login.js'
import { wechatRoutes } from './wechat.js'

export { authenticate } from './auth.js'
export { can } from './rbac.js'
export const routes = { ...authRoutes, ...codeRoutes, ...userRoutes, ...wechatRoutes, ...miniLoginRoutes, ...mailRoutes, ...lifecycleRoutes, ...taskRoutes }
