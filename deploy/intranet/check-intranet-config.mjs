#!/usr/bin/env node
/**
 * Diagnose why the intranet market cannot load its catalog.
 *
 *   node check-intranet-config.mjs
 *
 * The market has two modes. By default it calls the admin service (which holds the database and
 * object-store credentials); the desktop only needs the service address, which has a non-secret
 * default. Setting DSH_MARKET_MYSQL_URL explicitly switches to the legacy direct-MySQL mode.
 * This script checks whichever mode the configuration selects, in the same order the market
 * does, and prints which step fails — never the secrets themselves.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

const DEFAULT_ADMIN_URL = 'http://10.78.52.124:18080'
const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const file = join(home, 'dsh-market', 'intranet.env')
console.log(`DSH_HOME: ${home}`)
console.log(`config file: ${file}`)

let values = {}
try {
  values = parseEnv(readFileSync(file, 'utf8'))
  console.log('[ok] config file readable')
} catch (error) {
  if (error.code === 'ENOENT') {
    console.log('[note] no config file — the default service address is used (API mode).')
  } else {
    console.log(`[FAIL] config file exists but cannot be read: ${error.code ?? error.message}`)
    process.exit(1)
  }
}
const pick = key => process.env[key] ?? values[key]

const mysqlUrl = pick('DSH_MARKET_MYSQL_URL')
if (mysqlUrl !== undefined && mysqlUrl !== '') {
  // ---- Legacy direct-MySQL mode -------------------------------------------------------------
  console.log('mode: direct MySQL (DSH_MARKET_MYSQL_URL is set)')
  try {
    const parsed = new URL(mysqlUrl)
    const problems = []
    if (parsed.protocol !== 'mysql:') problems.push(`protocol must be mysql: (got ${parsed.protocol})`)
    if (!parsed.hostname) problems.push('host is missing')
    if (!parsed.username) problems.push('user is missing')
    if (parsed.pathname.length <= 1) problems.push('database name is missing (a raw # in the password cuts the URL here — URL-encode it as %23)')
    if (problems.length > 0) {
      console.log(`[FAIL] DSH_MARKET_MYSQL_URL: ${problems.join('; ')}`)
      process.exit(1)
    }
    console.log(`[ok] DSH_MARKET_MYSQL_URL parses (host ${parsed.hostname}, port ${parsed.port || '3306'}, database ${parsed.pathname.slice(1)})`)
  } catch {
    console.log('[FAIL] DSH_MARKET_MYSQL_URL is not a valid URL. URL-encode special characters in the password (@ → %40, # → %23).')
    process.exit(1)
  }
  const endpoint = pick('DSH_MARKET_MINIO_ENDPOINT') ?? 'http://127.0.0.1:9000'
  try {
    const parsed = new URL(endpoint)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.href !== `${parsed.origin}/`) {
      console.log('[FAIL] DSH_MARKET_MINIO_ENDPOINT must be an origin like http://host:9000 — no path, no query.')
      process.exit(1)
    }
    console.log(`[ok] MinIO endpoint ${parsed.origin}`)
  } catch {
    console.log('[FAIL] DSH_MARKET_MINIO_ENDPOINT is not a valid URL.')
    process.exit(1)
  }
  const access = pick('DSH_MARKET_MINIO_ACCESS_KEY') ?? ''
  const secret = pick('DSH_MARKET_MINIO_SECRET_KEY') ?? ''
  if ((access === '') !== (secret === '')) {
    console.log('[FAIL] MinIO keys: set BOTH access and secret key, or neither.')
    process.exit(1)
  }
  console.log('[ok] direct-mode configuration is complete.')
  process.exit(0)
}

// ---- Default API mode -----------------------------------------------------------------------
const rawAdmin = pick('DSH_MARKET_ADMIN_URL') ?? DEFAULT_ADMIN_URL
let admin
try {
  admin = new URL(rawAdmin)
  if (!['http:', 'https:'].includes(admin.protocol) || admin.href !== `${admin.origin}/`) throw new Error()
} catch {
  console.log(`[FAIL] DSH_MARKET_ADMIN_URL "${rawAdmin}" must be a plain origin like http://host:18080.`)
  process.exit(1)
}
console.log(`mode: admin service API (${admin.origin})`)
try {
  const response = await fetch(`${admin.origin}/api/health`, { signal: AbortSignal.timeout(6000), redirect: 'error' })
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.ok !== true) {
    console.log(`[FAIL] the service answered ${response.status} ${body?.code ?? ''} — it is up but its database is not reachable.`)
    process.exit(1)
  }
  console.log(`[ok] service healthy (version ${body.value?.serviceVersion ?? '?'}, database ${body.value?.databaseVersion ?? '?'})`)
  const catalog = await fetch(`${admin.origin}/api/market/catalog`, { signal: AbortSignal.timeout(6000), redirect: 'error' })
  const list = await catalog.json().catch(() => null)
  if (!catalog.ok || list?.ok !== true) {
    console.log(`[FAIL] the catalog endpoint answered ${catalog.status} ${list?.code ?? ''}.`)
    process.exit(1)
  }
  console.log(`[ok] catalog loads (${Array.isArray(list.value) ? list.value.length : 0} plugins). The market should work.`)
} catch (error) {
  console.log(`[FAIL] cannot reach the service at ${admin.origin}: ${error.name === 'TimeoutError' ? 'timeout' : error.code ?? error.message}.`)
  console.log('       Check the address, that dsh-admin-service is running, and the firewall between this machine and it.')
  process.exit(1)
}