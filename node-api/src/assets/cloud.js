import { requireManagement } from './access.js'

const isLocal = env => ['local', 'private'].includes(env.DEPLOYMENT_MODE?.toLowerCase()) ||
  env.FILE_STORAGE_DRIVER?.toLowerCase() === 'local'

export function buckets(env) {
  const config = name => ({
    bucket: env['COS_BUCKETS_' + name + '_BUCKET'] ?? false,
    region: env['COS_BUCKETS_' + name + '_REGION'] ?? false
  })
  return { public: config('PUBLIC'), private: config('PRIVATE') }
}

function cloud({ env }) {
  if (!isLocal(env)) return buckets(env)
  return {
    driver: 'local',
    public: { bucket: env.LOCAL_STORAGE_PUBLIC_BUCKET || 'store', baseUrl: env.LOCAL_STORAGE_PUBLIC_BASE_URL || '/storage' },
    private: { bucket: env.LOCAL_STORAGE_PRIVATE_BUCKET || 'raw' },
    temp: { bucket: env.LOCAL_STORAGE_TEMP_BUCKET || 'temp' }
  }
}

export async function tokenPolicy(ctx, config, privateBucket) {
  const match = /^([a-z0-9-]+)-(\d+)$/.exec(config.bucket)
  if (!match || !/^[a-z0-9-]+$/.test(config.region || '')) ctx.error(400, 'Unsupported COS bucket.')
  // Coercing an array or object can silently select the ordinary bucket policy.
  const { key = '' } = ctx.query
  if (typeof key !== 'string') ctx.error(400, 'Invalid COS key.')
  const [, shortName, appId] = match
  const prefix = 'qcs::cos:' + config.region + ':uid/' + appId + ':prefix//' + appId + '/' + shortName + '/'
  const operations = ['PutObject', 'PostObject', 'HeadObject', 'GetObject', 'InitiateMultipartUpload',
    'ListMultipartUploads', 'ListParts', 'UploadPart', 'CompleteMultipartUpload']
  const reads = ['HeadObject', 'GetObject', 'ListMultipartUploads', 'ListParts']
  const writes = operations.filter(op => !reads.includes(op))
  const actions = values => values.map(value => 'name/cos:' + value)
  // Preserve the deployed Yii federation policy on the wire. Never read
  // principal, region, action names or the allowed buckets from user input.
  const allow = { action: actions(operations), effect: 'allow', principal: { qcs: ['*'] }, resource: [prefix + '*'] }
  const statement = [allow]
  if (key.startsWith('subtitles/')) {
    await requireManagement(ctx)
    if (!key.startsWith('subtitles/' + ctx.user.id + '/') || !/^subtitles\/\d+\/[a-f0-9]{32}\.json$/.test(key)) {
      ctx.error(403, 'Invalid subtitle upload scope.')
    }
    allow.resource = [prefix + key]
  } else {
    statement.push({ effect: 'deny', action: actions(privateBucket ? ['*'] : writes), resource: [prefix + 'subtitles/*'] })
  }
  return { version: '2.0', statement }
}

export function credentials(ctx) {
  const { SECRET_ID: secretId, SECRET_KEY: secretKey } = ctx.env
  if (!secretId || !secretKey) ctx.error(503, 'COS storage is not configured')
  return { secretId, secretKey }
}

async function issue(ctx, publicOnly = false) {
  if (isLocal(ctx.env)) {
    ctx.status(403)
    return { code: 'FEATURE_DISABLED', message: '该功能在本地部署模式下不可用', feature: 'cos-storage' }
  }
  const config = buckets(ctx.env)
  const bucket = publicOnly ? config.public.bucket : ctx.query.bucket || config.public.bucket
  if (!bucket || ![config.public.bucket, config.private.bucket].includes(bucket)) ctx.error(400, 'Unsupported COS bucket.')
  const privateBucket = config.private.bucket === bucket
  // Yii selects the public region first for a shared bucket. The private
  // subtitle deny still applies whenever that same bucket is also private.
  const target = bucket === config.public.bucket ? config.public : config.private
  const policy = await tokenPolicy(ctx, target, privateBucket)
  const { default: sdk } = await import('tencentcloud-sdk-nodejs-sts')
  const client = new sdk.sts.v20180813.Client({
    credential: credentials(ctx), region: target.region,
    profile: { signMethod: 'TC3-HMAC-SHA256', httpProfile: { reqTimeout: 30, reqMethod: 'POST' } }
  })
  // PHP urlencode escapes asterisks in wildcard resource and action names.
  const encoded = encodeURIComponent(JSON.stringify(policy)).replaceAll('*', '%2A')
  // The PHP SDK deserializes into public model properties, whereas the Node
  // SDK returns the whole upstream object. Keep the same explicit wire shape,
  // including null for absent fields, and never forward SDK additions.
  const { Credentials: c, ExpiredTime = null, Expiration = null, RequestId = null } =
    await client.GetFederationToken({ Name: 'mrpp', Policy: encoded })
  return {
    Credentials: c == null ? null : {
      Token: c.Token ?? null, TmpSecretId: c.TmpSecretId ?? null, TmpSecretKey: c.TmpSecretKey ?? null,
    },
    ExpiredTime, Expiration, RequestId,
  }
}

export const cloudRoutes = {
  'v1/tencent-cloud/cloud': cloud,
  'v1/tencent-cloud/token': ctx => issue(ctx),
  'v1/tencent-cloud/public-token': ctx => issue(ctx, true)
}
