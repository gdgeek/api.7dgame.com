import { readFileSync } from 'node:fs'
import mysql from 'mysql2/promise'
import { Redis } from 'ioredis'

// mysql2's text protocol expands objects into assignments. Only permit that in
// explicit SET clauses. A JSON object in a scalar WHERE parameter must never
// turn into a comparison or an identifier.
export function validateBindings(sql, values) {
  const scalar = value => value === null || ['number', 'string', 'boolean', 'bigint'].includes(typeof value) ||
    value instanceof Date || Buffer.isBuffer(value)
  const parts = sql.split('?')
  for (const [i, value] of values.entries()) {
    if (scalar(value)) continue
    if (Array.isArray(value) && /\bIN\s*\(\s*$/i.test(parts[i]) && value.length && value.every(scalar)) continue
    if (value && /\bSET\s+$/i.test(parts[i]) && !Array.isArray(value) &&
        Object.entries(value).every(([name, v]) => /^\w+$/.test(name) && scalar(v))) continue
    throw new TypeError('Invalid database parameter')
  }
}

// Keep counts, rows and related data on one connection even when the pool
// defaults to READ COMMITTED. The first consistent read fixes the snapshot.
export function readSnapshot(db, read) {
  return db.transaction(read, { isolation:'REPEATABLE READ', readOnly:true })
}

function database(connection, depth = 0) {
  return {
    async query(sql, values = []) {
      validateBindings(sql, values)
      const [rows] = await connection.query(sql, values)
      return rows
    },
    async one(sql, values) {
      const rows = await this.query(sql, values)
      return rows[0] ?? null
    },
    async transaction(work, { isolation, readOnly = false } = {}) {
      const db = depth ? connection : await connection.getConnection()
      const savepoint = 'nested_' + depth
      try {
        if (!depth && isolation) {
          if (!['REPEATABLE READ', 'READ COMMITTED', 'SERIALIZABLE'].includes(isolation)) throw new Error('Invalid isolation')
          await db.query('SET TRANSACTION ISOLATION LEVEL ' + isolation)
        }
        const start = readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION'
        await db.query(depth ? 'SAVEPOINT ' + savepoint : start)
        const result = await work(database(db, depth + 1))
        await db.query(depth ? 'RELEASE SAVEPOINT ' + savepoint : 'COMMIT')
        return result
      } catch (err) {
        try {
          await db.query(depth ? 'ROLLBACK TO SAVEPOINT ' + savepoint : 'ROLLBACK')
        } catch { db.destroy() }
        throw err
      } finally {
        if (!depth) db.release()
      }
    },
  }
}

export function connect(env) {
  const pool = mysql.createPool({
    // Pin the key for a cold caching_sha2_password handshake on non-TLS
    // connections. Do not enable unauthenticated public key retrieval.
    serverPublicKey: env.MYSQL_SERVER_PUBLIC_KEY ? readFileSync(env.MYSQL_SERVER_PUBLIC_KEY, 'utf8') : undefined,
    host: env.MYSQL_HOST || '127.0.0.1', port: Number(env.MYSQL_PORT || 3306),
    database: env.MYSQL_DB || env.MYSQL_DATABASE || 'bujiaban',
    user: env.MYSQL_USERNAME || env.MYSQL_USER, password: env.MYSQL_PASSWORD,
    charset: 'utf8mb4', jsonStrings: true, dateStrings: true, supportBigNumbers: true,
    connectTimeout: Number(env.MYSQL_CONNECT_TIMEOUT || 5000), connectionLimit: Number(env.MYSQL_POOL_SIZE || 10), queueLimit: 200,
  })
  if (env.MYSQL_SESSION_TIME_ZONE) {
    if (!/^[+-](?:0\d|1[0-3]):[0-5]\d$/.test(env.MYSQL_SESSION_TIME_ZONE)) throw new Error('Invalid MySQL timezone')
    pool.on('connection', connection => {
      connection.query('SET SESSION time_zone=?', [env.MYSQL_SESSION_TIME_ZONE], err => {
        if (err) connection.destroy()
      })
    })
  }
  const redis = new Redis({
    host: env.REDIS_HOST || '127.0.0.1', port: Number(env.REDIS_PORT || 6379),
    db: Number(env.REDIS_DB || 0), password: env.REDIS_PASSWORD || undefined,
    connectTimeout: 3000, commandTimeout: 3500, maxRetriesPerRequest: 1,
    autoResendUnfulfilledCommands: false, lazyConnect: true,
  })
  redis.on('error', () => {}) // commands reject, /health reports dependency state
  return { db: database(pool), redis, async close() { redis.disconnect(); await pool.end() } }
}

// Older school schemas use "principal" for the same foreign key.
export const principalColumn = async db => (await db.one("SHOW COLUMNS FROM edu_school LIKE 'principal_id'")) ? 'principal_id' : 'principal'
