import { vi } from 'vitest'

// This build is the intranet edition: `isIntranetMarket()` is true even with
// no configuration, and the public catalog is never consulted. The unit lane
// still carries upstream's public-market specs (registry, catalogs, policy,
// changelog, telemetry, updates…), which exercise the PUBLIC edition's
// behavior. Simulate that edition for the whole lane; a spec that tests the
// intranet edition opts back in with its own `vi.mock` of market-identity
// (tests/intranet-edition.spec.ts), and the config-detection intranet specs
// (tests/intranet.spec.ts) work either way because they stub the env/file.
vi.mock('../../src/market-identity.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/market-identity.ts')>(),
  IS_INTRANET_EDITION: false,
}))