import { randomInt } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { connect } from '../database.js'
import { error } from '../http.js'
import { deliver, mailBody, validEmail } from '../identity/mail.js'
import { randomKey } from '../identity/common.js'
import { retained } from '../scenes/publication.js'
import { webMigration } from './webmcp.js'
import { schemaCommand } from './schema.js'
import { taskMigration } from './task51.js'

const mailActions = ['simple', 'verification-code', 'password-reset', 'email-verify']
const commands = [
  'db/status | db/verify | db/init --confirm=<database> | db/upgrade --confirm=<database>',
  'db/nickname/plan | db/nickname/verify | db/nickname/up --confirm=<database>',
  'db/file-references/plan | db/file-references/verify | db/file-references/up --confirm=<database>',
  'db/dev-rbac/plan | db/dev-rbac/verify | db/dev-rbac/up --confirm=bujiaban_development',
  'db/account-deletion/plan --id=<account>',
  'web-mcp-publication-retention/plan [after=0] [limit=100]',
  'web-mcp-p1-migrate/plan|up [1]', 'web-mcp-p2-migrate/plan|up|verify [1]',
  'web-mcp-authoring-migrate/plan|up [1]', 'task51-migrate/plan|up [1]',
  'test-email/send <email>', 'email-test/' + mailActions.join('|') + '|all <email>',
]

export async function retentionPlan(ctx, after = '0', limit = '100') {
  if (!/^\d+$/.test(after) || !Number.isSafeInteger(+after) || !/^\d+$/.test(limit) || +limit < 1 || +limit > 100) {
    throw new Error('after must be >= 0 and limit must be 1..100')
  }
  const retainedVersions = retained(ctx)
  const ids = await ctx.db.query('SELECT DISTINCT scene_id FROM scene_publication_revision WHERE scene_id>? AND byte_length>0 ORDER BY scene_id LIMIT ?', [+after, +limit + 1])
  const scenes = []
  for (const { scene_id } of ids.slice(0, +limit)) {
    const rows = await ctx.db.query('SELECT publication_version_id,byte_length,created_at FROM scene_publication_revision ' +
      'WHERE scene_id=? AND byte_length>0 ORDER BY id DESC LIMIT 18446744073709551615 OFFSET ?', [scene_id, retainedVersions - 1])
    const versions = rows.map(row => ({
      publicationVersionId: row.publication_version_id, byteLength: +row.byte_length, createdAt: +row.created_at,
    }))
    scenes.push({ sceneId: +scene_id, retainedVersions, reserveNextPublication: true, expiredVersionCount: versions.length,
      reclaimableBodyBytes: versions.reduce((sum, row) => sum + row.byteLength, 0), versions })
  }
  return { dryRun: true, retainedVersions, scenes, nextAfter: ids.length > +limit ? scenes.at(-1).sceneId : null }
}

function testMessage(action) {
  const subject = '【XR UGC平台】'
  switch (action) {
    case 'verification-code':
      return { ...mailBody(String(randomInt(1000000)).padStart(6, '0'), {}, false), subject: subject + '邮箱验证码' }
    case 'password-reset':
      return { subject: subject + '密码重置请求', text: '测试重置链接（60 分钟） https://bujiaban.com/reset-password?token=' + randomKey() }
    case 'email-verify':
      return { subject: subject + '邮箱验证', text: '测试验证令牌 ' + randomKey() }
    default:
      return { subject: subject + '邮件功能测试', text: '这是一封测试邮件，用于验证邮件发送功能是否正常。' }
  }
}

async function testEmail(ctx, action, recipient) {
  if (!validEmail(recipient) || ![...mailActions, 'all'].includes(action)) throw new Error('Invalid mail command or recipient.')
  const results = []
  for (const kind of action === 'all' ? mailActions : [action]) {
    if (results.length) await wait(2000)
    const ok = await deliver(ctx, recipient, testMessage(kind), '测试')
    results.push(kind + (ok ? '=OK' : '=FAILED'))
  }
  if (results.some(line => line.endsWith('FAILED'))) throw new Error(results.join('\n'))
  return results.join('\n')
}

export async function runConsole(ctx, [command, ...args]) {
  if (!command || ['help', '--help', 'email-test', 'email-test/index'].includes(command)) return commands.join('\n')
  if (command.startsWith('db/')) return schemaCommand(ctx, command, args)
  if (command === 'web-mcp-publication-retention/plan' && args.length <= 2) {
    return JSON.stringify(await retentionPlan(ctx, ...args), null, 4)
  }
  if (args.length === 1 && (command === 'test-email/send' || command.startsWith('email-test/'))) {
    return testEmail(ctx, command === 'test-email/send' ? 'simple' : command.split('/')[1], args[0])
  }
  const migration = /^(task51|web-mcp-(?:p1|p2|authoring))-migrate\/(plan|up|verify)$/.exec(command)
  const authority = migration?.[1] === 'task51' ? '--db=task51CoordinatorDb' : '--db=db'
  const positional = args.filter(arg => arg !== authority && arg !== '--interactive=0')
  if (!migration || (positional.length && !(migration[2] === 'up' && positional.length === 1 && positional[0] === '1')) ||
      (migration[2] === 'verify' && migration[1] !== 'web-mcp-p2')) throw new Error('Unsupported command or arguments.')
  return migration[1] === 'task51' ? taskMigration(ctx, migration[2]) : webMigration(ctx, migration[1].slice(8), migration[2])
}

if (import.meta.main) {
  const services = connect(process.env)
  try {
    console.log(await runConsole({ ...services, env: process.env, error }, process.argv.slice(2)))
  } catch (err) {
    // Keep SQL, credentials and email addresses out of CI logs.
    console.error(err.code ? 'Console failed (' + err.code + ')' : err.message)
    process.exitCode = 1
  } finally { await services.close() }
}
