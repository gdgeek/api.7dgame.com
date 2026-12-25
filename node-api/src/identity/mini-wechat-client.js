const api = 'https://api.weixin.qq.com'
const jsonLimit = 16 * 1024
const imageLimit = 1024 * 1024
const pngStart = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

const unavailable = () => new Error('WeChat Mini Program service unavailable.')
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
const nonblank = value => typeof value === 'string' && /^[!-~]{1,1024}$/.test(value)

async function readBody(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw unavailable()
  }
  // Bound decoded bytes even on compressed and chunked responses.
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw unavailable()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function imageType(bytes) {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(pngStart) && bytes.subarray(-12).equals(pngEnd)) return 'png'
  if (bytes.length > 5 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return 'jpeg'
}

// Reuse one client per configured app. Each instance owns its credentials and token generation.
export function createMiniWechatClient({ appId, secret, version = 'release' }, fetchImpl = fetch) {
  if (!nonblank(appId) || !nonblank(secret) || !['release', 'trial', 'develop'].includes(version)) {
    throw new Error('Invalid WeChat Mini Program configuration.')
  }

  async function request(path, body, image = false) {
    try {
      const response = await fetchImpl(api + path, {
        redirect: 'error', signal: AbortSignal.timeout(5000),
        ...body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : { method: 'GET' },
      })
      const bytes = await readBody(response, image ? imageLimit : jsonLimit)
      // WeChat may return a JSON error with HTTP 200 instead of a QR image.
      if (image) {
        const type = imageType(bytes)
        if (type) return 'data:image/' + type + ';base64,' + bytes.toString('base64')
      }
      if (bytes.length > jsonLimit) throw unavailable()
      const result = JSON.parse(bytes.toString('utf8'))
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw unavailable()
      return result
    } catch {
      // Transport and parse errors may contain the request URL or part of the body.
      throw unavailable()
    }
  }

  let cached
  let pending
  async function refresh() {
    const startedAt = Date.now()
    const data = await request('/cgi-bin/stable_token', {
      grant_type: 'client_credential', appid: appId, secret, force_refresh: false,
    })
    if ((data.errcode !== undefined && data.errcode !== 0) || !nonblank(data.access_token) ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) throw unavailable()
    const seconds = Math.min(data.expires_in, 7200)
    cached = { value: data.access_token, expiresAt: startedAt + (seconds - Math.min(60, seconds / 10)) * 1000 }
    return cached
  }

  function accessToken() {
    if (cached && cached.expiresAt > Date.now()) return cached
    pending ??= refresh().finally(() => { pending = undefined })
    return pending
  }

  async function image(scene) {
    if (typeof scene !== 'string' || !/^[a-zA-Z0-9!#$&'()*+,\/:;=?@._~-]{1,32}$/.test(scene)) {
      throw new Error('Invalid WeChat Mini Program scene.')
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken()
      const result = await request('/wxa/getwxacodeunlimit?' + new URLSearchParams({ access_token: token.value }), {
        scene, page: 'pages/auth/site-confirm', env_version: version, check_path: version === 'release',
      }, true)
      if (typeof result === 'string') return result
      if (![40001, 40014, 42001].includes(result.errcode)) throw unavailable()
      // A late failure from an older request must not invalidate a newer token.
      if (cached === token) cached = undefined
    }
    throw unavailable()
  }

  async function identity(code) {
    if (!nonblank(code)) throw new Error('Invalid WeChat Mini Program code.')
    const query = new URLSearchParams({ appid: appId, secret, js_code: code, grant_type: 'authorization_code' })
    const { errcode, openid, unionid } = await request('/sns/jscode2session?' + query)
    if ([40029, 40163, 40226].includes(errcode)) {
      throw Object.assign(new Error('WeChat Mini Program code rejected.'), { code: 'WECHAT_CODE_REJECTED' })
    }
    if ((errcode !== undefined && errcode !== 0) || !validId(openid) ||
        (unionid !== undefined && !validId(unionid))) throw unavailable()
    return unionid === undefined ? { openid } : { openid, unionid }
  }

  return { image, identity }
}
