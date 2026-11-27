import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { Client } from 'minio'
import { createConnection, type RowDataPacket } from 'mysql2/promise'
import { Agent, fetch } from 'undici'
import { fileFromTar } from './catalog-npm.ts'
import { intranetAdminUrl, intranetEnvironment, intranetUsesMysql } from './intranet-config.ts'
import type { ExtraResult, SourceInfo } from './catalogs.ts'
import type { Registry, RegistryPlugin } from './registry.ts'
import { isExactReleaseVersion } from './release-candidates.ts'
import { NPM_NAME_RE } from './sources.ts'

const MAX_UNPACKED_BYTES = 256 * 1024 * 1024
const PACKAGES_DIR = '.dsh-market-packages'
const SHA256_RE = /^[a-f0-9]{64}$/iu
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u
const OBJECT_RE = /^(?:[a-z0-9_-][a-z0-9._+-]*\/)*[a-z0-9_-][a-z0-9._+-]*\.tgz$/iu

interface CatalogRow extends RowDataPacket {
  package_name: string
  version: string
  display_name: string
  author: string
  category: string
  description_zh: string
  description_en: string
  package_url: string
  sha256: string
  published_on: string
}

/** One catalog entry as the admin service's /api/market/catalog returns it (camelCase, object
 * key already resolved server-side; the store address is deliberately absent). */
interface ApiCatalogRow {
  packageName: string
  version: string
  displayName: string
  author: string
  category: string
  descriptionZh: string
  descriptionEn: string
  sha256: string
  publishedOn: string
  object: string
}

export interface IntranetPackage {
  object: string
  sha256: string
}

const source = {
  id: 'intranet', kind: 'policy', label: { zh: '内网目录', en: 'Intranet catalog', ja: '社内カタログ' },
  where: '', locked: true,
} satisfies Partial<SourceInfo>

const categories = {
  tools: { zh: '工具', en: 'Tools', ja: 'ツール' },
  themes: { zh: '主题', en: 'Themes', ja: 'テーマ' },
}

function storageConfig(env: NodeJS.ProcessEnv) {
  const endpoint = new URL(env.DSH_MARKET_MINIO_ENDPOINT ?? 'http://127.0.0.1:9000')
  const bucket = env.DSH_MARKET_MINIO_BUCKET ?? 'dsh-market-plugins'
  const accessKey = env.DSH_MARKET_MINIO_ACCESS_KEY ?? ''
  const secretKey = env.DSH_MARKET_MINIO_SECRET_KEY ?? ''
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.href !== `${endpoint.origin}/`
    || !BUCKET_RE.test(bucket) || (accessKey === '') !== (secretKey === '')) {
    throw new Error('Invalid MinIO configuration')
  }
  return { endpoint, bucket, accessKey, secretKey, region: env.DSH_MARKET_MINIO_REGION || 'us-east-1' }
}

function packageUrl(storage: ReturnType<typeof storageConfig>, object: string): string {
  return `${storage.endpoint.origin}/${storage.bucket}/${object}`
}

function pluginFromRow(row: CatalogRow, storage: ReturnType<typeof storageConfig>): RegistryPlugin | null {
  const object = row.package_url.slice(`${storage.endpoint.origin}/${storage.bucket}/`.length)
  if (!NPM_NAME_RE.test(row.package_name) || !isExactReleaseVersion(row.version) || !row.display_name.trim()
    || !/^[a-z0-9][a-z0-9-]{0,59}$/u.test(row.category) || !SHA256_RE.test(row.sha256)
    || !OBJECT_RE.test(object) || row.package_url !== packageUrl(storage, object)) return null
  return {
    name: row.display_name.trim(), owner: row.author, npm: row.package_name, version: row.version,
    url: `https://dsh-market.invalid/intranet/${row.package_name}`,
    category: row.category, description: { zh: row.description_zh, en: row.description_en },
    added: row.published_on, install: '',
    intranetPackage: { object, sha256: row.sha256.toLowerCase() },
  }
}

function pluginFromApiRow(row: ApiCatalogRow): RegistryPlugin | null {
  if (typeof row?.packageName !== 'string' || typeof row?.version !== 'string' || typeof row?.displayName !== 'string'
    || typeof row?.category !== 'string' || typeof row?.sha256 !== 'string' || typeof row?.object !== 'string') return null
  if (!NPM_NAME_RE.test(row.packageName) || !isExactReleaseVersion(row.version) || !row.displayName.trim()
    || !/^[a-z0-9][a-z0-9-]{0,59}$/u.test(row.category) || !SHA256_RE.test(row.sha256) || !OBJECT_RE.test(row.object)) return null
  return {
    name: row.displayName.trim(), owner: row.author ?? '', npm: row.packageName, version: row.version,
    url: `https://dsh-market.invalid/intranet/${row.packageName}`,
    category: row.category, description: { zh: row.descriptionZh ?? '', en: row.descriptionEn ?? '' },
    added: row.publishedOn ?? '', install: '',
    intranetPackage: { object: row.object, sha256: row.sha256.toLowerCase() },
  }
}

/**
 * Catalog through the admin service: the desktop holds no database or object-store credential,
 * only the service address. The service answers the shared envelope; a failure maps onto the
 * same source codes the direct path uses, so the UI localizes it identically.
 */
async function loadIntranetCatalogApi(env: NodeJS.ProcessEnv): Promise<ExtraResult> {
  const admin = intranetAdminUrl(env)
  if (admin === null) {
    return { info: { ...source, status: 'failed', count: 0, skipped: 0, error: { code: 'intranet-config', detail: '' } }, registry: null }
  }
  const dispatcher = new Agent()
  try {
    const response = await fetch(`${admin.origin}/api/market/catalog`, { dispatcher, signal: AbortSignal.timeout(8000), redirect: 'error' })
    const body = await response.json().catch(() => null) as { ok?: boolean; value?: unknown; code?: string } | null
    if (!response.ok || body === null || body.ok !== true || !Array.isArray(body.value)) {
      const code = body?.code === 'database-unavailable' ? 'network' : 'intranet-data'
      return { info: { ...source, where: admin.origin, status: 'failed', count: 0, skipped: 0, error: { code, detail: '' } }, registry: null }
    }
    const rows = body.value as ApiCatalogRow[]
    const plugins = rows.flatMap(row => {
      const plugin = pluginFromApiRow(row)
      return plugin === null ? [] : [plugin]
    })
    const skipped = rows.length - plugins.length
    if (plugins.length === 0 && skipped > 0) {
      return { info: { ...source, where: admin.origin, status: 'failed', count: 0, skipped, error: { code: 'intranet-data', detail: '' } }, registry: null }
    }
    const updated = createHash('sha256').update(JSON.stringify(plugins)).digest('hex')
    if (lastCatalog?.updated !== updated) lastCatalog = { updated, count: plugins.length, categories, plugins }
    return { info: { ...source, where: admin.origin, status: 'ok', count: plugins.length, skipped }, registry: lastCatalog }
  } catch (error) {
    const reason = (error as Error).name === 'TimeoutError' || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'timeout' : 'network'
    return { info: { ...source, where: admin.origin, status: 'failed', count: 0, skipped: 0, error: { code: reason, detail: '' } }, registry: null }
  } finally {
    await dispatcher.destroy()
  }
}

let lastCatalog: Registry | undefined

export async function loadIntranetCatalog(env: NodeJS.ProcessEnv = process.env): Promise<ExtraResult> {
  env = intranetEnvironment(env)
  // Default path: the admin service holds the credentials. Direct MySQL stays available for
  // dev/legacy setups that explicitly set DSH_MARKET_MYSQL_URL.
  if (!intranetUsesMysql(env)) return loadIntranetCatalogApi(env)
  let storage: ReturnType<typeof storageConfig>
  let mysqlUrl: URL
  try {
    storage = storageConfig(env)
    mysqlUrl = new URL(env.DSH_MARKET_MYSQL_URL ?? '')
    if (mysqlUrl.protocol !== 'mysql:' || !mysqlUrl.hostname || !mysqlUrl.username || mysqlUrl.pathname.length <= 1) throw new Error()
  } catch {
    return { info: { ...source, status: 'failed', count: 0, skipped: 0, error: { code: 'intranet-config', detail: '' } }, registry: null }
  }
  try {
    const connection = await createConnection({ uri: mysqlUrl.href, connectTimeout: 5000, dateStrings: true })
    let rows: CatalogRow[]
    try {
      const result = await connection.query<CatalogRow[]>({
        sql: `SELECT package_name, version, display_name, author, category, description_zh, description_en,
                     package_url, sha256, published_on FROM market_plugins WHERE enabled = TRUE ORDER BY package_name`,
        timeout: 5000,
      })
      rows = result[0]
    } finally {
      connection.destroy()
    }
    const plugins = rows.flatMap(row => {
      const plugin = pluginFromRow(row, storage)
      return plugin === null ? [] : [plugin]
    })
    const skipped = rows.length - plugins.length
    if (plugins.length === 0 && skipped > 0) {
      return { info: { ...source, status: 'failed', count: 0, skipped, error: { code: 'intranet-data', detail: '' } }, registry: null }
    }
    const updated = createHash('sha256').update(JSON.stringify(plugins)).digest('hex')
    if (lastCatalog?.updated !== updated) lastCatalog = { updated, count: plugins.length, categories, plugins }
    return { info: { ...source, status: 'ok', count: plugins.length, skipped }, registry: lastCatalog }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const reason = code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR' || code === 'ER_TABLEACCESS_DENIED_ERROR' ? 'intranet-auth'
      : code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR' || code === 'ER_BAD_DB_ERROR' ? 'intranet-data'
        : code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code === 'ETIMEDOUT' ? 'timeout' : 'network'
    return { info: { ...source, status: 'failed', count: 0, skipped: 0, error: { code: reason, detail: '' } }, registry: null }
  }
}

export function intranetInstallTarget(pkg: IntranetPackage): string {
  // DSH anchors `file:./…` to the CLI directory before handing it to pnpm.
  // The explicit file spec below resolves inside the profile where pnpm runs.
  return `file:${PACKAGES_DIR}/${pkg.sha256}.tgz`
}

export class IntranetInstallError extends Error {}

/** Keep the verified package in the profile so pnpm can use it on later runs. */
export async function downloadIntranetPackage(
  entry: RegistryPlugin & { intranetPackage: IntranetPackage }, profileDirectory: string, env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const pkg = entry.intranetPackage
  const dir = join(profileDirectory, PACKAGES_DIR)
  const dispatcher = new Agent()
  let temp: string | undefined
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    temp = await mkdtemp(join(dir, 'download-'))
    const file = join(temp, 'package.tgz')
    const resolved = intranetEnvironment(env)
    let url: string
    if (intranetUsesMysql(resolved)) {
      const storage = storageConfig(resolved)
      url = packageUrl(storage, pkg.object)
      if (storage.accessKey !== '') {
        const client = new Client({
          endPoint: storage.endpoint.hostname, port: Number(storage.endpoint.port) || undefined,
          useSSL: storage.endpoint.protocol === 'https:', region: storage.region,
          accessKey: storage.accessKey, secretKey: storage.secretKey,
        })
        url = await client.presignedGetObject(storage.bucket, pkg.object, 120)
      }
    } else {
      // The service proxies the object store; the desktop never learns its address or keys.
      const admin = intranetAdminUrl(resolved)
      if (admin === null) throw new IntranetInstallError('内网配置不完整。请检查 DSH_MARKET_ADMIN_URL。 / The intranet setup is incomplete. Check DSH_MARKET_ADMIN_URL.')
      if (!entry.npm || !entry.version) {
        throw new IntranetInstallError('目录条目缺少包名或版本。请联系管理员。 / The catalog entry is missing its name or version. Contact your administrator.')
      }
      url = `${admin.origin}/api/market/package?name=${encodeURIComponent(entry.npm)}&version=${encodeURIComponent(entry.version)}`
    }
    const signal = AbortSignal.timeout(120_000)
    const response = await fetch(url, { dispatcher, signal, redirect: 'error' })
    if (!response.ok || response.body === null) {
      await response.body?.cancel()
      if (response.status === 404) throw new IntranetInstallError('找不到插件文件。请联系管理员。 / The plugin file is missing. Contact your administrator.')
      if (response.status === 401 || response.status === 403) {
        throw new IntranetInstallError('文件服务拒绝下载。请联系管理员。 / The file server refused the download. Contact your administrator.')
      }
      throw new IntranetInstallError('文件服务暂时不可用。请重试。 / The file server is unavailable. Try again.')
    }
    const digest = createHash('sha256')
    await pipeline(response.body, new Transform({
      transform(chunk: Buffer, _encoding, done) {
        digest.update(chunk)
        done(null, chunk)
      },
    }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal })
    if (digest.digest('hex') !== pkg.sha256) {
      throw new IntranetInstallError('插件文件与目录记录不符。请联系管理员。 / The plugin file failed its checksum. Contact your administrator.')
    }
    let manifest: Record<string, unknown> | null = null
    try {
      const data = await pipeline(createReadStream(file), createGunzip(), async source => {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of source as AsyncIterable<Buffer>) {
          size += chunk.length
          if (size > MAX_UNPACKED_BYTES) throw new RangeError('Intranet package exceeds the unpacked size limit')
          chunks.push(chunk)
        }
        return fileFromTar(Buffer.concat(chunks, size), 'package/package.json')
      })
      if (data !== null) manifest = JSON.parse(data.toString('utf8')) as Record<string, unknown>
    } catch { /* Report unreadable and mismatched manifests together. */ }
    if (manifest === null || manifest.name !== entry.npm || manifest.version !== entry.version) {
      throw new IntranetInstallError('包名或版本与目录不符。请联系管理员。 / The package name or version differs from the catalog. Contact your administrator.')
    }
    await rename(file, join(dir, `${pkg.sha256}.tgz`))
    return manifest
  } catch (error) {
    if (error instanceof IntranetInstallError) throw error
    throw new IntranetInstallError('下载中断或文件无法保存。请重试。 / The download was interrupted or the file could not be saved. Try again.')
  } finally {
    await dispatcher.destroy()
    if (temp !== undefined) await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}
