import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { marketBranding } from '../src/intranet-config.ts'
import { marketDictionaries } from '../src/client/locales.ts'

it('uses the configured name for the market heading and all translated market entries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-market-branding-'))
  try {
    const directory = join(home, 'dsh-market')
    await mkdir(directory)
    await writeFile(join(directory, 'intranet.env'), [
      'DSH_MARKET_TITLE=" 辽宁公安插件市场 "',
      'DSH_MARKET_SUBTITLE="浏览单位内部插件。"',
      'DSH_MARKET_MINIO_SECRET_KEY="server-only"',
    ].join('\n'))

    const branding = marketBranding({ DSH_HOME: home })
    expect(branding).toEqual({ title: '辽宁公安插件市场', subtitle: '浏览单位内部插件。' })
    expect(marketBranding({ DSH_HOME: home, DSH_MARKET_TITLE: '内网工具' }).title).toBe('内网工具')
    const dictionaries = marketDictionaries(branding)
    for (const dictionary of Object.values(dictionaries)) {
      expect(dictionary).toMatchObject({ nav: branding.title, intranetTitle: branding.title, intranetSubtitle: branding.subtitle })
      expect(dictionary.addMenuMarket).toContain(branding.title)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('keeps the localized defaults when no display copy is configured', () => {
  const branding = marketBranding({ DSH_MARKET_TITLE: '  ' })
  expect(branding).toEqual({})
  expect(marketDictionaries(branding).zh).toMatchObject({ nav: '插件市场', intranetTitle: '内网插件市场', intranetSubtitle: '' })
})
