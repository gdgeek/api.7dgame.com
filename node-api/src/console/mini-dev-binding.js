// Explicit one-time installation for the trial site only. Never imported by app startup.
import { readFile } from 'node:fs/promises'
import { connect } from '../database.js'
import { devBindingEnabled } from '../identity/mini-dev-binding.js'
import { miniLoginEnabled } from '../identity/mini-login.js'

const name = 'bujiaban_development'
if (process.argv[2] !== '--confirm=' + name || !devBindingEnabled(process.env) || !miniLoginEnabled(process.env)) {
  throw new Error('Requires the configured trial deployment and --confirm=bujiaban_development')
}
const io = connect(process.env)
try {
  const current = await io.db.one('SELECT DATABASE() AS db')
  if (current?.db !== name) throw new Error('Unexpected database, stopped')
  const ddl = await readFile(new URL('../../db/optional-mini-dev-binding.sql', import.meta.url), 'utf8')
  await io.db.query(ddl)
  console.log('Created wechat_mini_dev_binding on the development site')
} catch (err) {
  console.error('Installation stopped:', err.code || 'database unavailable')
  process.exitCode = 1
} finally { await io.close() }
