#!/usr/bin/env node
/**
 * Publish a plugin to the intranet market: upload its .tgz to MinIO and upsert the catalog row.
 *
 *   node deploy/intranet/publish-plugin.mjs <plugin.tgz> [options]          # preview (default)
 *   node deploy/intranet/publish-plugin.mjs <plugin.tgz> --commit           # upload + insert
 *
 * Run it from the repo root (so `minio` and `mysql2` resolve from node_modules), on a machine
 * that can reach the object store and the database. Publishing needs WRITE credentials — the
 * market's reader account (SELECT / GetObject only) is not enough:
 *   - MySQL account with INSERT/UPDATE on dsh_market.market_plugins
 *   - MinIO account with s3:PutObject on the bucket
 *
 * Config comes from CLI flags > process env > an env file (--env-file, default ./.env.intranet
 * then <DSH_HOME>/dsh-market/intranet.env). The same DSH_MARKET_* keys the market uses.
 *
 * The package name and version are read from the tarball's own package.json (authoritative, the
 * same fact the market verifies on install). package_url is built from the configured MinIO
 * endpoint + bucket so it matches what dsh-admin-service expects; a mismatch makes the service
 * skip the row and the catalog come up empty.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { parseEnv } from 'node:util'
import { gunzipSync } from 'node:zlib'

const NPM_NAME_RE = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/iu
const OBJECT_RE = /^(?:[a-z0-9_-][a-z0-9._+-]*\/)*[a-z0-9_-][a-z0-9._+-]*\.tgz$/iu
const SHA256_RE = /^[a-f0-9]{64}$/iu
const CATEGORY_RE = /^[a-z0-9][a-z0-9-]{0,59}$/u
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

function fail(message) {
  console.error(`[FAIL] ${message}`)
  process.exit(1)
}

// ---- args -----------------------------------------------------------------------------------
const argv = { _: [] }
const raw = process.argv.slice(2)
for (let i = 0; i < raw.length; i++) {
  const arg = raw[i]
  if (arg === '--help' || arg === '-h') argv.help = true
  else if (arg === '--commit') argv.commit = true
  else if (arg === '--dry-run') argv.commit = false
  else if (arg.startsWith('--')) {
    const key = arg.slice(2)
    const next = raw[i + 1]
    if (next === undefined || next.startsWith('--')) argv[key] = true
    else { argv[key] = next; i++ }
  } else argv._.push(arg)
}

if (argv.help || argv._.length === 0) {
  console.log(`Usage: node publish-plugin.mjs <plugin.tgz> [options]

Options:
  --commit                 Actually upload to MinIO and upsert the row (default: preview only)
  --dry-run                Preview only (the default)
  --display-name <text>    Catalog display name (default: package name)
  --author <text>          Author shown in the catalog (default: package.json author or '')
  --category <id>          tools | themes (default: tools)
  --zh <text>              Chinese description (default: package.json description or '')
  --en <text>              English description (default: package.json description or '')
  --object <key>           MinIO object key (default: <name>/<version>/<file.tgz>, scoped @ / -)
  --env-file <path>        Config file (default: ./.env.intranet then <DSH_HOME>/dsh-market/intranet.env)
  --mysql-url <url>        Override DSH_MARKET_MYSQL_URL (needs INSERT/UPDATE)
  --minio-endpoint <url>   Override DSH_MARKET_MINIO_ENDPOINT
  --minio-bucket <name>    Override DSH_MARKET_MINIO_BUCKET
  --minio-access-key <k>   Override DSH_MARKET_MINIO_ACCESS_KEY (needs PutObject)
  --minio-secret-key <k>   Override DSH_MARKET_MINIO_SECRET_KEY

Example:
  node deploy/intranet/publish-plugin.mjs ./dsh-notify-1.0.0.tgz --display-name 内部通知 --zh 发送团队通知。 --en "Send team notifications." --commit`)
  process.exit(argv.help ? 0 : 1)
}

const file = argv._[0]
if (!existsSync(file)) fail(`file not found: ${file}`)

// ---- config ---------------------------------------------------------------------------------
const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const envFile = argv['env-file'] ?? (existsSync('.env.intranet') ? '.env.intranet' : join(dshHome, 'dsh-market', 'intranet.env'))
let fileValues = {}
try {
  fileValues = parseEnv(readFileSync(envFile, 'utf8'))
  console.log(`config file: ${envFile}`)
} catch {
  console.log(`config file: ${envFile} (not readable — using environment/flags only)`)
}
const pick = (flag, key) => argv[flag] ?? process.env[key] ?? fileValues[key]

const mysqlUrl = pick('mysql-url', 'DSH_MARKET_MYSQL_URL')
const endpointRaw = pick('minio-endpoint', 'DSH_MARKET_MINIO_ENDPOINT') ?? 'http://127.0.0.1:9000'
const bucket = pick('minio-bucket', 'DSH_MARKET_MINIO_BUCKET') ?? 'dsh-market-plugins'
const accessKey = pick('minio-access-key', 'DSH_MARKET_MINIO_ACCESS_KEY') ?? ''
const secretKey = pick('minio-secret-key', 'DSH_MARKET_MINIO_SECRET_KEY') ?? ''
const region = process.env.DSH_MARKET_MINIO_REGION ?? fileValues.DSH_MARKET_MINIO_REGION ?? 'us-east-1'

let endpoint
try {
  endpoint = new URL(endpointRaw)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.href !== `${endpoint.origin}/`) throw new Error()
} catch {
  fail(`MinIO endpoint must be a plain origin like http://host:9000 (got ${endpointRaw})`)
}
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket)) fail(`invalid bucket name: ${bucket}`)
if ((accessKey === '') !== (secretKey === '')) fail('MinIO access key and secret key must be set together (or both empty)')

// ---- read the tarball -----------------------------------------------------------------------
const archive = readFileSync(file)
const sha256 = createHash('sha256').update(archive).digest('hex')
const read = readManifest(archive)
if (read.error === 'not-gzip') fail(`文件不是有效的 gzip 压缩包：${file}。可能传输中损坏，或它不是 npm pack 出的 .tgz（比如其实是 .tar / .zip / 下载到的错误页）。`)
if (read.error === 'bad-json') fail('压缩包里的 package/package.json 不是合法 JSON。')
if (read.error !== undefined) fail(`压缩包里没有找到 package/package.json：${file}。请确认指向的是插件 npm pack 的产物（包内应含 package/package.json）。`)
const manifest = read.manifest
const name = manifest.name
const version = manifest.version
if (typeof name !== 'string' || !NPM_NAME_RE.test(name)) fail(`package.json name is not a valid npm name: ${name}`)
if (typeof version !== 'string' || !VERSION_RE.test(version)) fail(`package.json version is not an exact release: ${version}`)

const displayName = (argv['display-name'] ?? name).trim()
if (!displayName) fail('display name is empty')
const author = argv.author ?? (typeof manifest.author === 'string' ? manifest.author : manifest.author?.name ?? '')
const category = argv.category ?? 'tools'
if (!CATEGORY_RE.test(category)) fail(`category must match ${CATEGORY_RE} (got ${category})`)
const descriptionZh = argv.zh ?? manifest.description ?? ''
const descriptionEn = argv.en ?? manifest.description ?? ''

const safeName = name.replace(/^@/, '').replace(/\//g, '-')
const object = argv.object ?? `${safeName}/${version}/${basename(file)}`
if (!OBJECT_RE.test(object)) fail(`object key is invalid: ${object} (letters, digits, _ - . + and / segments, ending .tgz)`)
const packageUrl = `${endpoint.origin}/${bucket}/${object}`

// ---- preview --------------------------------------------------------------------------------
console.log('')
console.log(`package:     ${name}@${version}`)
console.log(`display:     ${displayName}  (${category}, by ${author || '—'})`)
console.log(`file:        ${file} (${archive.length} bytes)`)
console.log(`sha256:      ${sha256}`)
console.log(`object:      ${bucket}/${object}`)
console.log(`package_url: ${packageUrl}`)
console.log(`mysql:       ${mysqlUrl ? maskUrl(mysqlUrl) : '(not set)'}`)
console.log('')

if (!argv.commit) {
  console.log('Preview only. Re-run with --commit to upload and upsert the catalog row.')
  process.exit(0)
}
if (!mysqlUrl) fail('DSH_MARKET_MYSQL_URL is not set (needed to write the catalog row)')

// ---- upload + upsert ------------------------------------------------------------------------
const { Client } = await import('minio')
const { createConnection } = await import('mysql2/promise')

const client = new Client({
  endPoint: endpoint.hostname, port: Number(endpoint.port) || undefined,
  useSSL: endpoint.protocol === 'https:', region, accessKey, secretKey,
})
try {
  await client.putObject(bucket, object, archive, archive.length, { 'Content-Type': 'application/gzip' })
  console.log(`[ok] uploaded to ${bucket}/${object}`)
} catch (error) {
  fail(`MinIO upload failed: ${error.code ?? error.message} — the account needs s3:PutObject on ${bucket}`)
}

let connection
try {
  connection = await createConnection({ uri: mysqlUrl, connectTimeout: 8000, dateStrings: true })
} catch (error) {
  fail(`MySQL connection failed: ${error.code ?? error.message}`)
}
try {
  await connection.query(
    `INSERT INTO market_plugins
       (package_name, version, display_name, author, category, description_zh, description_en, package_url, sha256, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)
     ON DUPLICATE KEY UPDATE
       version = VALUES(version), display_name = VALUES(display_name), author = VALUES(author),
       category = VALUES(category), description_zh = VALUES(description_zh), description_en = VALUES(description_en),
       package_url = VALUES(package_url), sha256 = VALUES(sha256), enabled = TRUE`,
    [name, version, displayName, author, category, descriptionZh, descriptionEn, packageUrl, sha256],
  )
  console.log(`[ok] catalog row upserted for ${name}@${version}`)
} catch (error) {
  fail(`MySQL write failed: ${error.code ?? error.message} — the account needs INSERT/UPDATE on market_plugins`)
} finally {
  await connection.destroy()
}
console.log('Done. Refresh the market to see it. The service must use the same MinIO endpoint + bucket, or it skips the row.')

// ---- helpers --------------------------------------------------------------------------------
function maskUrl(url) {
  try {
    const u = new URL(url)
    if (u.password) u.password = '***'
    return u.href
  } catch { return '(invalid url)' }
}

/**
 * Read package/package.json from a gzipped tar. Mirrors the market's own fileFromTarball: only
 * regular-file entries (type '0' or NUL) count, so directories, links and pax headers are skipped
 * rather than mistaken for content. Returns {manifest} or {error: 'not-gzip'|'no-entry'|'bad-json'}.
 */
function readManifest(tgz) {
  let tar
  try { tar = gunzipSync(tgz) } catch { return { error: 'not-gzip' } }
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '').replace(/^\.\//, '')
    if (name === '') break
    const rawSize = header.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim()
    const size = Number.parseInt(rawSize, 8)
    if (!Number.isFinite(size) || size < 0) break
    const type = String.fromCharCode(header[156] ?? 0)
    offset += 512
    if ((type === '0' || type === '\0') && name === 'package/package.json') {
      try { return { manifest: JSON.parse(tar.subarray(offset, offset + size).toString('utf8')) } }
      catch { return { error: 'bad-json' } }
    }
    offset += Math.ceil(size / 512) * 512
  }
  return { error: 'no-entry' }
}