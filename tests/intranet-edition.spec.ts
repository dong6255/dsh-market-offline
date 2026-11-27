/**
 * The edition gate: this build is `dshmarket-intranet`, so the catalog comes
 * from MySQL and the public internet is never a fallback — not even before
 * intranet.env is in place. The deployment report that motivated this: an
 * offline machine whose market had not detected its configuration spent 75s
 * fetching awesome-dsh-plugin.com and registry.npmjs.org, then told the user
 * "目录加载失败，请稍后重试" — a retry cannot fix a missing configuration.
 *
 * The lane setup simulates the PUBLIC edition for upstream's specs; this file
 * opts back in to the edition this build actually is.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogLoadError, forgetCatalog, loadRegistry } from '../src/registry.ts'
import { getPolicy } from '../src/policy.ts'
import { isIntranetMarket, DEFAULT_INTRANET_ADMIN_URL } from '../src/intranet-config.ts'

vi.mock('../src/market-identity.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/market-identity.ts')>(),
  IS_INTRANET_EDITION: true,
}))

const { query, destroy } = vi.hoisted(() => ({ query: vi.fn(), destroy: vi.fn() }))
vi.mock('mysql2/promise', () => ({ createConnection: vi.fn(async () => ({ query, destroy })) }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  forgetCatalog()
})

describe('the intranet edition never falls back to the public internet', () => {
  it('is intranet with no configuration at all, and the policy closes every external surface', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-edition-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_MYSQL_URL', undefined)
      expect(isIntranetMarket()).toBe(true)
      expect(getPolicy()).toMatchObject({
        publicCatalog: false, userCatalogs: false, telemetry: false, comments: false, externalImages: false,
      })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('an unconfigured edition calls the default service and never falls back to the public internet', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-market-edition-'))
    try {
      vi.stubEnv('DSH_HOME', home)
      vi.stubEnv('DSH_MARKET_MYSQL_URL', undefined)
      const urls: string[] = []
      const fetch = vi.fn((url: string) => {
        urls.push(String(url))
        throw new Error('service unreachable')
      })
      vi.stubGlobal('fetch', fetch)

      const error = await loadRegistry().catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(CatalogLoadError)
      expect((error as CatalogLoadError).sources).toMatchObject([
        { id: 'intranet', status: 'failed', error: { code: 'network' } },
      ])
      // The default admin service was contacted; no public catalog ever was.
      const origin = new URL(DEFAULT_INTRANET_ADMIN_URL).origin
      expect(urls.length).toBeGreaterThan(0)
      for (const url of urls) expect(url.startsWith(origin)).toBe(true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('a configured edition loads MySQL and still makes no public request', async () => {
    vi.stubEnv('DSH_MARKET_MYSQL_URL', 'mysql://reader:private@127.0.0.1:32306/dsh_market')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    query.mockResolvedValueOnce([[{
      package_name: '@team/badge', version: '1.0.0', display_name: 'Badge', author: 'Team', category: 'tools',
      description_zh: '团队徽章', description_en: 'Team badge', published_on: '2026-11-25',
      package_url: 'http://127.0.0.1:9000/dsh-market-plugins/badge/1.0.0/badge.tgz', sha256: 'a'.repeat(64),
    }]])

    const registry = await loadRegistry()
    expect(registry.plugins.map(plugin => plugin.npm)).toEqual(['@team/badge'])
    expect(fetch).not.toHaveBeenCalled()
  })
})