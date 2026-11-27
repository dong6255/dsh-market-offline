/**
 * API mode: the intranet edition's default path. The desktop calls the admin service for the
 * catalog and package bytes and holds no database or object-store credential — only the service
 * address, which carries a non-secret default. Direct MySQL mode (intranet.spec.ts) is opt-in.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadIntranetPackage, loadIntranetCatalog } from '../src/intranet.ts'
import { DEFAULT_INTRANET_ADMIN_URL } from '../src/intranet-config.ts'
import { forgetCatalog, type RegistryPlugin } from '../src/registry.ts'

const apiRow = {
  packageName: '@team/badge', version: '1.0.0', displayName: 'Badge', author: 'Team', category: 'tools',
  descriptionZh: '团队徽章', descriptionEn: 'Team badge', publishedOn: '2026-11-25',
  sha256: 'a'.repeat(64), object: 'badge/1.0.0/badge.tgz',
}

function packLargeManifest(name: string, version: string): Buffer {
  const content = Buffer.from(JSON.stringify({ name, version }))
  const tar = Buffer.alloc(64 * 1024 * 1024 + 2048)
  tar.write('package/package.json')
  tar.write(content.length.toString(8).padStart(11, '0'), 124)
  tar.write('0', 156)
  content.copy(tar, 512)
  return gzipSync(tar, { level: 0 })
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  forgetCatalog()
})

describe('intranet market through the admin service', () => {
  it('reads the catalog from the default service address with no configuration', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-api-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_MYSQL_URL', undefined)
      const fetch = vi.fn(() => new Response(JSON.stringify({ ok: true, value: [apiRow] })))
      vi.stubGlobal('fetch', fetch)

      const result = await loadIntranetCatalog()
      expect(result.info).toMatchObject({ status: 'ok', count: 1, where: new URL(DEFAULT_INTRANET_ADMIN_URL).origin })
      expect(result.registry?.plugins).toMatchObject([{
        npm: '@team/badge', version: '1.0.0', intranetPackage: { object: 'badge/1.0.0/badge.tgz', sha256: apiRow.sha256 },
      }])
      expect(fetch).toHaveBeenCalledWith(`${new URL(DEFAULT_INTRANET_ADMIN_URL).origin}/api/market/catalog`, expect.objectContaining({ redirect: 'error' }))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('honors an overridden service address', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-api-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_ADMIN_URL', 'http://127.0.0.1:18080')
      const fetch = vi.fn(() => new Response(JSON.stringify({ ok: true, value: [apiRow] })))
      vi.stubGlobal('fetch', fetch)
      await loadIntranetCatalog()
      expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:18080/api/market/catalog', expect.anything())
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('maps a service failure envelope and a network failure onto source codes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-api-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_ADMIN_URL', 'http://127.0.0.1:18080')
      const unavailable = vi.fn(() => new Response(JSON.stringify({ ok: false, code: 'database-unavailable' }), { status: 503 }))
      vi.stubGlobal('fetch', unavailable)
      expect((await loadIntranetCatalog()).info).toMatchObject({ status: 'failed', error: { code: 'network' } })

      const broken = vi.fn(() => { throw new Error('connection refused') })
      vi.stubGlobal('fetch', broken)
      expect((await loadIntranetCatalog()).info).toMatchObject({ status: 'failed', error: { code: 'network' } })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('downloads and verifies an archive larger than 64 MiB through the service', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-market-api-download-'))
    try {
      const archive = packLargeManifest('@team/badge', '1.0.0')
      const sha256 = createHash('sha256').update(archive).digest('hex')
      const plugin: RegistryPlugin & { intranetPackage: { object: string; sha256: string } } = {
        name: 'Badge', owner: 'Team', url: 'https://dsh-market.invalid/intranet/@team/badge', category: 'tools',
        description: {}, npm: '@team/badge', version: '1.0.0', install: '', added: '',
        intranetPackage: { object: 'badge/1.0.0/badge.tgz', sha256 },
      }
      const fetch = vi.fn(() => new Response(new Uint8Array(archive)))
      vi.stubGlobal('fetch', fetch)

      expect(await downloadIntranetPackage(plugin, directory, {})).toMatchObject({ name: '@team/badge' })
      const origin = new URL(DEFAULT_INTRANET_ADMIN_URL).origin
      expect(fetch).toHaveBeenCalledWith(`${origin}/api/market/package?name=%40team%2Fbadge&version=1.0.0`, expect.objectContaining({ redirect: 'error' }))
      expect((await readFile(join(directory, '.dsh-market-packages', `${sha256}.tgz`))).equals(archive)).toBe(true)

      const missing = vi.fn(() => new Response(JSON.stringify({ ok: false, code: 'not-found' }), { status: 404 }))
      vi.stubGlobal('fetch', missing)
      await expect(downloadIntranetPackage(plugin, directory, {})).rejects.toThrow('missing')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
