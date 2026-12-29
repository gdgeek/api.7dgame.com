function pathname(value) {
  const url = URL.parse(value.replace(/^((?:https?:)?\/\/)\[ip\]/i, '$1local.invalid'), 'http://local.invalid')
  if (!url) return null
  try { return decodeURIComponent(url.pathname) } catch { return null }
}

// Local registrations include the bucket in the URL. Older records (including
// subtitles) can store only the filename in file.key, with the directory in url.
function matchesLocation(row, key, bucket, bases) {
  if (!row.url) return row.key === key
  const path = pathname(row.url)
  if (!path) return false
  if (bases.some(base => path.startsWith(base + '/'))) {
    return bases.some(base => path === base + '/' + bucket + '/' + key)
  }
  // Legacy CDN URLs need not contain a local storage prefix.
  return row.key === key || path.endsWith('/' + key)
}

export async function registeredUpload(ctx, { bucket, key, filename, md5 }) {
  const keys = key === filename ? [key] : [key, filename]
  const base = pathname(ctx.env.LOCAL_STORAGE_PUBLIC_BASE_URL || '/storage')?.replace(/\/+$/, '')
  const bases = ['/storage', '/api/storage']
  if (base != null && !bases.includes(base)) bases.push(base)
  // Compare the stored key as bytes. This keeps paths case-sensitive and
  // avoids forcing a four-byte request key into the legacy utf8mb3 collation.
  // The owner and digest remain indexed. A legacy filename may have many URLs.
  let after = 0
  const limit = 64
  for (;;) {
    const rows = await ctx.db.query('SELECT id,file.key,md5,url FROM file WHERE user_id=? AND CAST(file.key AS BINARY) IN (?) AND md5=? ' +
      'AND id>? ORDER BY id LIMIT ?', [ctx.user.id, keys, md5, after, limit])
    if (rows.some(row => keys.includes(row.key) && row.md5.toLowerCase() === md5 &&
        matchesLocation(row, key, bucket, bases))) return true
    if (rows.length < limit) return false
    after = rows.at(-1).id
  }
}
