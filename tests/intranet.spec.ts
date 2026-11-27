import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadIntranetPackage, intranetInstallTarget } from '../src/intranet.ts'
import { clientPolicy, getPolicy } from '../src/policy.ts'
import { CatalogLoadError, forgetCatalog, loadRegistry, type RegistryPlugin } from '../src/registry.ts'

const { query, destroy } = vi.hoisted(() => ({ query: vi.fn(), destroy: vi.fn() }))
vi.mock('mysql2/promise', () => ({ createConnection: vi.fn(async () => ({ query, destroy })) }))

const row = {
  package_name: '@team/badge', version: '1.0.0', display_name: 'Badge', author: 'Team', category: 'tools',
  description_zh: '团队徽章', description_en: 'Team badge', published_on: '2026-11-25',
  package_url: 'http://127.0.0.1:9000/dsh-market-plugins/badge/1.0.0/badge.tgz', sha256: 'a'.repeat(64),
}

function packManifest(name: string): Buffer {
  const content = Buffer.from(JSON.stringify({ name, version: row.version }))
  const header = Buffer.alloc(512)
  header.write('package/package.json')
  header.write(content.length.toString(8).padStart(11, '0'), 124)
  header.write('0', 156)
  return gzipSync(Buffer.concat([header, content, Buffer.alloc(512 - content.length)]))
}

// Direct MySQL/MinIO mode is now opt-in: an explicit MySQL URL selects it. Without one the
// market talks to the admin service (covered in intranet-api.spec.ts).
const directEnv = { DSH_MARKET_MYSQL_URL: 'mysql://reader:private@127.0.0.1:32306/dsh_market' }

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  forgetCatalog()
})

describe('intranet market', () => {
  it('loads the DSH home configuration for a desktop process with no MySQL environment variable', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-desktop-config-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_MYSQL_URL', undefined)
      await mkdir(join(home, 'dsh-market'))
      await writeFile(join(home, 'dsh-market', 'intranet.env'), 'DSH_MARKET_MYSQL_URL=mysql://reader:private@127.0.0.1:32306/dsh_market\n')
      query.mockResolvedValueOnce([[row]])
      expect((await loadRegistry()).plugins.map(plugin => plugin.npm)).toEqual([row.package_name])
      expect(getPolicy()).toMatchObject({ publicCatalog: false, userCatalogs: false })
      expect(process.env.DSH_MARKET_MYSQL_URL).toBeUndefined()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('loads only the MySQL catalog, skips external package URLs, and re-reads changes', async () => {
    vi.stubEnv('DSH_MARKET_MYSQL_URL', 'mysql://reader:private@127.0.0.1:32306/dsh_market')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    query.mockResolvedValueOnce([[row, { ...row, package_url: 'http://other.example/dsh-market-plugins/badge.tgz' }]])
    query.mockResolvedValueOnce([[]])

    const registry = await loadRegistry()
    expect(registry.sources).toMatchObject([{ id: 'intranet', count: 1, skipped: 1, locked: true }])
    expect(registry.plugins).toMatchObject([{
      npm: row.package_name, version: row.version, description: { zh: row.description_zh, en: row.description_en },
      intranetPackage: { object: 'badge/1.0.0/badge.tgz', sha256: row.sha256 },
    }])
    expect((await loadRegistry()).count).toBe(0)
    expect(destroy).toHaveBeenCalledTimes(2)
    expect(fetch).not.toHaveBeenCalled()
    expect(getPolicy()).toMatchObject({ publicCatalog: false, userCatalogs: false, telemetry: false })
    expect(clientPolicy()).toEqual({ comments: false, externalImages: false })
  })

  it('reports database failures without exposing connection details or using a fallback', async () => {
    vi.stubEnv('DSH_MARKET_MYSQL_URL', 'mysql://reader:private@127.0.0.1:32306/dsh_market')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    query.mockRejectedValueOnce(Object.assign(new Error('sensitive database details'), { code: 'ER_NO_SUCH_TABLE' }))

    const result = await loadRegistry().catch(error => error as unknown)
    expect(result).toBeInstanceOf(CatalogLoadError)
    expect(result).toMatchObject({ sources: [{ status: 'failed', error: { code: 'intranet-data', detail: '' } }] })
    expect(String(result)).not.toContain('sensitive')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('exposes a stable file to pnpm only after the checksum and manifest match', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-market-intranet-test-'))
    try {
      const archive = packManifest(row.package_name)
      const sha256 = createHash('sha256').update(archive).digest('hex')
      const pkg = { object: 'badge/1.0.0/badge.tgz', sha256 }
      const plugin: RegistryPlugin & { intranetPackage: typeof pkg } = {
        name: 'Badge', owner: 'Team', url: 'https://dsh-market.invalid/intranet/@team/badge', category: 'tools',
        description: {}, npm: row.package_name, version: row.version, install: '', added: '', intranetPackage: pkg,
      }
      const fetch = vi.fn(() => new Response(new Uint8Array(archive)))
      vi.stubGlobal('fetch', fetch)

      await expect(downloadIntranetPackage({ ...plugin, intranetPackage: { ...pkg, sha256: row.sha256 } }, directory, directEnv))
        .rejects.toThrow('checksum')
      await expect(downloadIntranetPackage({ ...plugin, npm: 'wrong-package' }, directory, directEnv))
        .rejects.toThrow('differs from the catalog')
      expect(await readdir(join(directory, '.dsh-market-packages'))).toEqual([])

      expect(await downloadIntranetPackage(plugin, directory, directEnv)).toMatchObject({ name: row.package_name })
      const target = intranetInstallTarget(pkg)
      expect(target).toBe(`file:.dsh-market-packages/${sha256}.tgz`)
      expect(await readFile(join(directory, target.slice('file:'.length)))).toEqual(archive)
      expect(fetch).toHaveBeenCalledWith(row.package_url, expect.objectContaining({ redirect: 'error' }))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
