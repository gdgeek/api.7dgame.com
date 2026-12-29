const buckets = ['raw', 'store', 'temp', 'derived']
export const isStorageBucket = name => buckets.includes(name)

export function storageBase(env = {}) {
  return (env.LOCAL_STORAGE_PUBLIC_BASE_URL || '/storage').replace(/\/+$/, '')
}

function address(value) {
  const url = URL.parse(String(value ?? '').replace(/^((?:https?:)?\/\/)\[ip\]/i, '$1local.invalid'), 'http://local.invalid')
  const path = url?.pathname ?? ''
  try { return { url, path: decodeURIComponent(path) } }
  catch { return { url, path, malformed: true } }
}

// Read the configured prefix as well as both historical public routes.
// Only parse addresses here. Each caller chooses which buckets it accepts.
export function storageAddress(env, value) {
  const result = address(value)
  const configured = address(storageBase(env)).path.replace(/\/+$/, '')
  for (const base of [configured, '/api/storage', '/storage']) {
    if (!result.path.startsWith(base + '/')) continue
    // A prefix may overlap an old route. Only a real bucket resolves it.
    result.local = true
    const suffix = result.path.slice(base.length + 1)
    const slash = suffix.indexOf('/')
    if (slash < 0 || !isStorageBucket(suffix.slice(0, slash))) continue
    return { ...result, bucket: suffix.slice(0, slash), key: suffix.slice(slash + 1) }
  }
  return result
}
