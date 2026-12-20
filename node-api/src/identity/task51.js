import { lstat, readFile } from 'node:fs/promises'
import { digest, enabled, secretMatches } from './common.js'

const publicOrigin = 'https://api.xrteeth.com'
const executionTable = 'task51_stage_b_execution'
const maxBytes = 16384
const canonicalSecret = value => typeof value === 'string' && /^[\w-]{43}$/.test(value) &&
  secretMatches(value, Buffer.from(value, 'base64url').toString('base64url'))
const matches = pattern => value => typeof value === 'string' && pattern.test(value)
const nonzeroHash = matches(/^(?!0{64}$)[a-f0-9]{64}$/)
const evidenceRef = value => typeof value === 'string' && value.length <= 512 &&
  /^reports\/[A-Za-z0-9._/-]+\.json$/.test(value) && value.split('/').every(segment => !['', '.', '..'].includes(segment))
const instant = milliseconds => new Date(milliseconds).toISOString()
const sqlTime = ms => instant(ms).slice(0, 23).replace('T', ' ')
function validTime(input) {
  if (typeof input !== 'string') return false
  const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(input)
  if (!parts || parts[1].startsWith('0000') || !Number.isFinite(Date.parse(input))) return false
  return instant(Date.parse(parts[1])).startsWith(parts[1])
}
function dbTime(value) {
  const stamp = String(value).replace(' ', 'T') + 'Z'
  if (!validTime(stamp)) throw new Error('Invalid database time.')
  return Date.parse(stamp)
}

const both = {
  approvalRef: value => typeof value === 'string' && value.length <= 191 && /^WP3-TASK51-[A-Z0-9-]*MEMORY-RUNNER[A-Z0-9-]*STAGE-B-[0-9]{8}$/.test(value),
  executionId: matches(/^task51-stage-b-[a-z0-9-]{8,96}$/),
  productionDirectMatrixEvidenceRef: evidenceRef,
  productionDirectMatrixSubjectDigest: nonzeroHash,
}
const stage = {
  ...both,
  schema: 'wp3-task51-stage-b-execution-approval-v3',
  protocol: 'wp3-task51-memory-runner-v1',
  stageAApprovalRef: value => typeof value === 'string' && value.length <= 191 && /^WP3-REL-TASK51-[A-Z0-9-]*MEMORY-RUNNER[A-Z0-9-]*STAGE-A-[0-9]{8}$/.test(value),
  claimCapabilitySha256: nonzeroHash, stageAReleaseEvidenceSha256: nonzeroHash,
  stageACoordinatorServerReleaseEvidenceSha256: nonzeroHash, stageANetworkAttestorReleaseEvidenceSha256: nonzeroHash,
  coordinatorOrigin: publicOrigin, coordinatorServerPublishSha: matches(/^[a-f0-9]{40}$/),
  status: 'APPROVED', oneShot: true, currentWindowOnly: true,
  authorizedControlPostCount: 1, authorizedLoginCount: 4, authorizedLogoutCount: 4, authorizedLogicalGetCount: 56,
  productionDirectMatrixSchema: 'wp3-task51-production-direct-matrix-v1', productionDirectMatrixAuthorizedCellCount: 256,
  issuedAt: validTime, expiresAt: validTime,
}
const runner = {
  ...both,
  schema: 'wp3-task51-stage-b-runner-export-receipt-v3',
  status: 'EVIDENCE_BOUND', globalExactOneProved: false,
  globalConsumptionEvidenceRef: null, globalConsumptionEvidenceSha256: null, exportedAt: validTime,
  stageBExecutionEvidenceSha256: nonzeroHash, stageBNetworkReceiptEvidenceSha256: nonzeroHash,
  runnerFragmentEvidenceSha256: nonzeroHash, runnerResultEvidenceSha256: nonzeroHash, productionDirectMatrixEvidenceSha256: nonzeroHash,
  stageBExecutionEvidenceRef: evidenceRef, stageBNetworkReceiptEvidenceRef: evidenceRef,
  runnerFragmentEvidenceRef: evidenceRef, runnerResultEvidenceRef: evidenceRef,
}

const invalid = ctx => ctx.error(400, 'Task 5.1 artifact rejected.')
const expired = ctx => ctx.error(410, 'Task 5.1 execution window is no longer current.')
const conflict = ctx => ctx.error(409, 'Task 5.1 exact-one transition was rejected.')
const unavailable = ctx => ctx.error(500, 'Task 5.1 coordinator is unavailable.')

// Every v3 input and receipt is a flat object with an exact set of ASCII scalar
// fields. Check the original bytes too, rejecting duplicate keys and trailing data.
function canonical(row) {
  return JSON.stringify(row, Object.keys(row).sort()) + '\n'
}
function parse(ctx, shape) {
  const raw = ctx.rawBody.toString('latin1')
  let row
  try { row = JSON.parse(raw) } catch { invalid(ctx) }
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== Object.keys(shape).length ||
      /[^\x00-\x7f]/.test(raw) || !Object.entries(shape).every(([key, expected]) =>
        Object.hasOwn(row, key) && (typeof expected === 'function' ? expected(row[key]) : row[key] === expected)) ||
      canonical(row) !== raw || (shape === stage && Date.parse(row.expiresAt) <= Date.parse(row.issuedAt))) invalid(ctx)
  return row
}

async function releaseSha() {
  const file = new URL('../../GIT_COMMIT', import.meta.url)
  try {
    const stats = await lstat(file)
    if (!stats.isFile() || stats.size > 41) return null
    const contents = await readFile(file, 'latin1')
    if (/^[a-f0-9]{40}\n?$/.test(contents)) return contents.slice(0, 40)
  } catch {}
  return null
}

async function ready(ctx) {
  const { env, req } = ctx
  const secret = env.TASK51_STAGE_B_INTERNAL_TOKEN?.trim()
  const sha = env.TASK51_STAGE_B_COORDINATOR_SERVER_PUBLISH_SHA?.trim()
  if (!enabled(env.TASK51_STAGE_B_COORDINATOR_ENABLED) || !canonicalSecret(secret) ||
      !/^(prod)?$/i.test((env.YII_ENV ?? '').trim()) || !/^(0|false|no|off)?$/i.test((env.YII_DEBUG ?? '').trim()) ||
      env.TASK51_STAGE_B_COORDINATOR_PUBLIC_ORIGIN?.trim() !== publicOrigin || req.headers.host !== 'api.xrteeth.com' ||
      !sha || sha !== await releaseSha()) ctx.error(404, 'Task 5.1 Stage B coordinator is not available.')
  return { sha, secret }
}

const clock = async db => dbTime((await db.one('SELECT UTC_TIMESTAMP(3) AS stamp')).stamp)
const lockedRow = (db, id) => db.one('SELECT * FROM ' + executionTable + ' WHERE execution_id=? FOR UPDATE', [id])
const sameMatrix = (row, artifact) => row.production_direct_matrix_evidence_ref === artifact.productionDirectMatrixEvidenceRef &&
  row.production_direct_matrix_subject_digest === artifact.productionDirectMatrixSubjectDigest
const sameStage = (row, artifact, hash) => row && row.approval_ref === artifact.approvalRef && row.stage_b_sha256 === hash &&
  secretMatches(row.claim_capability_sha256, artifact.claimCapabilitySha256) && sameMatrix(row, artifact)
const metadata = row => ({
  approvalRef: row.approval_ref, executionId: row.execution_id, expiresAt: instant(dbTime(row.expires_at)),
  stageBExecutionEvidenceSha256: row.stage_b_sha256, state: row.state,
})

async function swap(ctx, db, id, state, version, changes) {
  const result = await db.query('UPDATE ' + executionTable + ' SET ? WHERE execution_id=? AND state=? AND state_version=?',
    [changes, id, state, version])
  if (result.affectedRows !== 1) conflict(ctx)
}

async function transition(db, id, version, hash, at) {
  const states = ['ISSUED', 'CLAIMED', 'CONSUMED']
  await db.query('INSERT INTO task51_stage_b_transition SET ?', [{
    execution_id: id, ordinal: version, from_state: states[version - 1] ?? null, to_state: states[version],
    state_version: version, evidence_sha256: hash, occurred_at: sqlTime(at),
  }])
}

async function issue(ctx, db, input, hash) {
  const start = Date.parse(input.issuedAt)
  const end = Date.parse(input.expiresAt)
  function checkWindow(at) {
    if (at < start || at >= end || end - start < 2100000 || end - start > 7200000) expired(ctx)
  }
  const at = await clock(db)
  checkWindow(at)
  const row = {
    execution_id: input.executionId, approval_ref: input.approvalRef, stage_b_sha256: hash,
    claim_capability_sha256: input.claimCapabilitySha256, coordinator_origin: publicOrigin,
    coordinator_server_publish_sha: input.coordinatorServerPublishSha, state: 'ISSUED',
    state_version: 0, claim_count: 0, consumption_count: 0, issued_at: sqlTime(start), expires_at: sqlTime(end),
    created_at: sqlTime(at), updated_at: sqlTime(at),
    production_direct_matrix_evidence_ref: input.productionDirectMatrixEvidenceRef,
    production_direct_matrix_subject_digest: input.productionDirectMatrixSubjectDigest,
  }
  try {
    await db.query('INSERT INTO ' + executionTable + ' SET ?', [row])
  } catch (err) {
    if (err.errno !== 1062 || err.sqlState !== '23000') throw err
    const stored = await lockedRow(db, input.executionId)
    if (!sameStage(stored, input, hash)) conflict(ctx)
    return { success: true, data: metadata(stored) }
  }
  const inserted = await clock(db)
  checkWindow(inserted)
  if (inserted !== at) await swap(ctx, db, input.executionId, 'ISSUED', 0, { created_at: sqlTime(inserted), updated_at: sqlTime(inserted) })
  await transition(db, input.executionId, 0, hash, inserted)
  return { success: true, data: metadata(row) }
}

async function claim(ctx, db, input, hash) {
  const row = await lockedRow(db, input.executionId)
  if (!sameStage(row, input, hash)) invalid(ctx)
  if (row.state !== 'ISSUED' || +row.state_version !== 0) conflict(ctx)
  const at = await clock(db)
  if (Date.parse(input.expiresAt) - at < 1815000) expired(ctx)
  const receipt = canonical({
    approvalRef: input.approvalRef, claimCount: 1, claimedAt: instant(at), coordinatorOrigin: input.coordinatorOrigin,
    coordinatorServerPublishSha: input.coordinatorServerPublishSha, executionId: input.executionId, expiresAt: input.expiresAt,
    globalExactOneClaimed: true, schema: 'wp3-task51-stage-b-global-claim-receipt-v1',
    stageBExecutionEvidenceSha256: hash, state: 'CLAIMED',
  })
  await swap(ctx, db, input.executionId, 'ISSUED', 0, {
    state: 'CLAIMED', state_version: 1, claim_count: 1, claimed_at: sqlTime(at),
    claim_receipt_canonical: receipt, claim_receipt_sha256: digest(receipt), updated_at: sqlTime(at),
  })
  await transition(db, input.executionId, 1, hash, at)
  return receipt
}

async function consume(ctx, db, input, hash, ref, sha) {
  const row = await lockedRow(db, input.executionId)
  if (!row || row.coordinator_origin !== publicOrigin || row.coordinator_server_publish_sha !== sha || !sameMatrix(row, input)) invalid(ctx)
  if (row.state === 'CONSUMED') {
    if (row.runner_export_receipt_sha256 !== hash || row.runner_export_receipt_ref !== ref) conflict(ctx)
    const receipt = row.consumption_receipt_canonical
    if (!receipt?.length || digest(receipt) !== row.consumption_receipt_sha256) unavailable(ctx)
    return receipt.toString()
  }
  if (row.approval_ref !== input.approvalRef || row.stage_b_sha256 !== input.stageBExecutionEvidenceSha256) invalid(ctx)
  if (row.state !== 'CLAIMED' || +row.state_version !== 1) conflict(ctx)
  const at = await clock(db)
  const exported = Date.parse(input.exportedAt)
  const started = dbTime(row.claimed_at)
  if (at >= dbTime(row.expires_at) || exported >= at) expired(ctx)
  if (exported < started) invalid(ctx)
  const receipt = canonical({
    approvalRef: input.approvalRef, consumedAt: instant(at), consumptionCount: 1, executionId: input.executionId,
    globalExactOneProved: true, runnerExportReceiptEvidenceRef: ref, runnerExportReceiptEvidenceSha256: hash,
    schema: 'wp3-task51-stage-b-global-consumption-receipt-v1', stageBExecutionEvidenceSha256: input.stageBExecutionEvidenceSha256,
    startedAt: instant(started), status: 'CONSUMED',
  })
  await swap(ctx, db, input.executionId, 'CLAIMED', 1, {
    state: 'CONSUMED', state_version: 2, consumption_count: 1, consumed_at: sqlTime(at),
    runner_export_receipt_ref: ref, runner_export_receipt_sha256: hash, consumption_receipt_canonical: receipt,
    consumption_receipt_sha256: digest(receipt), updated_at: sqlTime(at),
  })
  await transition(db, input.executionId, 2, hash, at)
  return receipt
}

export async function coordinate(ctx, action, { sha, secret }) {
  const headers = ctx.req.headers
  if (action === 'claim') {
    if (headers.origin !== 'https://d.xrugc.com') ctx.error(403, 'Claim origin is not allowed.')
  } else if (!secretMatches(secret, headers['x-task51-internal-token'])) ctx.error(403, 'Invalid internal token.')
  const length = headers['content-length']
  if ((length != null && (!/^\d+$/.test(length) || +length > maxBytes)) ||
      !ctx.rawBody?.length || ctx.rawBody.length > maxBytes) ctx.error(400, 'Task 5.1 request body is invalid.')
  const exporting = action === 'consume'
  const ref = headers[exporting ? 'x-task51-runner-export-receipt-ref' : 'x-task51-claim-capability']
  if (!ref || typeof ref !== 'string') ctx.error(400, 'Required control-plane header is missing.')
  const input = parse(ctx, exporting ? runner : stage)
  if (exporting ? !evidenceRef(ref) : (input.coordinatorServerPublishSha !== sha ||
      !canonicalSecret(ref) || !secretMatches(input.claimCapabilitySha256, digest(ref)))) invalid(ctx)
  const hash = digest(ctx.rawBody)
  const handler = { issue, claim, consume }[action]
  try {
    const result = await ctx.db.transaction(db => handler(ctx, db, input, hash, ref, sha), { isolation: 'REPEATABLE READ' })
    if (typeof result === 'string') ctx.header('Content-Type', 'application/json; charset=UTF-8')
    return result
  } catch (err) {
    if ([400, 409, 410].includes(err.status)) throw err
    unavailable(ctx)
  }
}

export const taskRoutes = Object.fromEntries(['issue', 'claim', 'consume'].map(action => [
  'v1/task51-stage-b/' + action, async ctx => {
    ctx.header('Cache-Control', 'no-store, private, max-age=0')
    ctx.header('Pragma', 'no-cache')
    ctx.header('Expires', '0')
    ctx.header('X-Content-Type-Options', 'nosniff')
    const result = await coordinate(ctx, action, await ready(ctx))
    // Yii negotiates errors, but a successful issue always returns JSON.
    // Claim and consume already set the canonical receipt's content type.
    if (action === 'issue') ctx.format = 'json'
    return result
  },
]))
