import { usesOwnerGuard } from './identity/wechat-history.js'
import { getHeapStatistics } from 'node:v8'
// Deliberately read-only. This checks local configuration and the selected
// schema, without issuing a token, sending email or contacting a cloud service.
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { access, constants, readFile } from 'node:fs/promises'
import { connect } from './database.js'
import { error, rules } from './http.js'
import { unsupportedRules } from './identity/rbac.js'
import { codeSettings } from './identity/codes.js'
import { smtpOptions } from './identity/mail.js'
import { enabled } from './identity/common.js'
import { sharedWriteConfigErrors, useIdentity } from './identity/provider.js'
import { checkStorage, retained } from './scenes/publication.js'
import { health, deployment } from './platform.js'
import { configured as devicesConfigured, managementDisabled } from './devices.js'

const required = [
  'user', 'user_info', 'auth_assignment', 'auth_item', 'auth_item_child', 'auth_rule', 'organization',
  'user_organization', 'edu_school', 'edu_student', 'edu_teacher', 'edu_class', 'edu_class_group',
  'group', 'group_user', 'group_verse', 'property', 'verse_property', 'tags', 'verse_tags',
  'version', 'phototype', 'webmcp_authoring_task', 'invitation_record',
]

export async function preflight(ctx) {
  const { env, db } = ctx
  const failures = [], warnings = []
  if (managementDisabled(env)) warnings.push('SN_MANAGEMENT_DISABLED')
  try {
    const key = createPrivateKey(await readFile(env.JWT_KEY || '/var/www/.ssh/jwt-key.pem'))
    const pub = createPublicKey(await readFile(env.JWT_PUB_KEY || '/var/www/.ssh/jwt-key-pub.pem'))
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || !pub.equals(createPublicKey(key))) failures.push('JWT_KEY_PAIR')
  } catch { failures.push('JWT_KEY_FILES') }
  let login
  try { login=codeSettings(env); retained(ctx) } catch { failures.push('LOGIN_CODE_OR_PUBLICATION_CONFIG') }
  const { checks } = await health({ ...ctx, status() {} })
  for (const [name, check] of Object.entries(checks)) if (check.status !== 'up') failures.push(name)
  if (checks.database.status === 'up') {
    try {
      const rows = await db.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()')
      const available = new Set(rows.map(row => row.TABLE_NAME))
      const tables = [...required]
      if (login?.read !== 'redis') tables.push('user_linked')
      const features = deployment({env,header(){}}).features
      if (features.wechatLogin) tables.push('token','wechat')
      if (features.wechatLogin || features.wechatMiniLogin) {
        if (await usesOwnerGuard(db, env)) tables.push('wechat_mini_dev_binding', 'wechat_dev_owner_guard')
        else tables.push('wx')
      }
      if (enabled(env.TASK51_STAGE_B_COORDINATOR_ENABLED)) tables.push('task51_stage_b_execution', 'task51_stage_b_transition')
      for (const name of tables) if (!available.has(name)) failures.push('table:' + name)
      if (['auth_rule','auth_item','auth_item_child'].every(name=>available.has(name)) &&
          await unsupportedRules(db,rules.map(r=>r.route))) failures.push('RBAC_RULE_UNSUPPORTED')
      if (!available.has('domain')) warnings.push('domain/info')
      if (!available.has('experience_space') || !available.has('experience_space_version')) warnings.push('EXPERIENCE_SPACE_SCHEMA')
      if (!available.has('device_sn') || !available.has('audit_log') || !devicesConfigured(env)) warnings.push('SN_MANAGEMENT')
      await checkStorage(ctx)
      await db.query('WITH RECURSIVE probe(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM probe WHERE n<2) SELECT n FROM probe')
    } catch { failures.push('PUBLICATION_STORAGE_OR_MYSQL_CAPABILITIES') }
  }
  if (env.FILE_STORAGE_DRIVER === 'local' || /^(local|private)$/.test(env.DEPLOYMENT_MODE || '')) {
    try { await access(env.LOCAL_STORAGE_ROOT || 'storage', constants.R_OK | constants.W_OK | constants.X_OK) }
    catch { failures.push('LOCAL_STORAGE_ROOT') }
  } else if (!env.SECRET_ID || !env.SECRET_KEY) warnings.push('COS')
  if (!smtpOptions(env)) warnings.push('SMTP')
  if (env.SWAGGER_ENABLED !== 'false' && (!env.SWAGGER_USERNAME || !env.SWAGGER_PASSWORD)) warnings.push('SWAGGER')
  failures.push(...sharedWriteConfigErrors(env))
  if (useIdentity(ctx) && !env.IDENTITY_AUTH_BASE_URL?.trim() && !failures.includes('IDENTITY_AUTH_BASE_URL')) failures.push('IDENTITY_AUTH_BASE_URL')
  return { ok: !failures.length, failures, warnings }
}

if (import.meta.main) {
  const services = connect(process.env)
  try {
    const result = await preflight({ ...services, env:process.env, error })
    console.log(JSON.stringify({ ...result, runtime: {
      node:process.version, heapLimitBytes:getHeapStatistics().heap_size_limit, stderrWritable:process.stderr.writable,
    } }))
    if (!result.ok) process.exitCode = 1
  } finally { await services.close() }
}
