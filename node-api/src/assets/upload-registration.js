import { storageAddress } from './storage-address.js'

// Local registrations include the bucket in the URL. Older records (including
// subtitles) can store only the filename in file.key, with the directory in url.
function matchesLocation(row, key, bucket, env) {
  if (!row.url) return row.key === key
  const address = storageAddress(env, row.url)
  if (!address.path || address.malformed) return false
  if (address.local) return address.bucket === bucket && address.key === key
  // Legacy CDN URLs need not contain a local storage prefix.
  return row.key === key || address.path.endsWith('/' + key)
}

export async function registeredUpload(ctx, { bucket, key, filename, md5 }) {
  const keys = key === filename ? [key] : [key, filename]
  // Compare the stored key as bytes. This keeps paths case-sensitive and
  // avoids forcing a four-byte request key into the legacy utf8mb3 collation.
  // The owner and digest remain indexed. A legacy filename may have many URLs.
  let after = 0
  const limit = 64
  for (;;) {
    const rows = await ctx.db.query('SELECT id,file.key,md5,url FROM file WHERE user_id=? AND CAST(file.key AS BINARY) IN (?) AND md5=? ' +
      'AND id>? ORDER BY id LIMIT ?', [ctx.user.id, keys, md5, after, limit])
    if (rows.some(row => keys.includes(row.key) && row.md5.toLowerCase() === md5 &&
        matchesLocation(row, key, bucket, ctx.env))) return true
    if (rows.length < limit) return false
    after = rows.at(-1).id
  }
}
