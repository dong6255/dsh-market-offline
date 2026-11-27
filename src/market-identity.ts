export const MARKET_PACKAGE_NAME = 'dshmarket-intranet'
export const MARKET_PACKAGE_NAMES = [MARKET_PACKAGE_NAME, 'dshmarket', 'dsh-market'] as const
export const MARKET_PACKAGE_NAME_SET: ReadonlySet<string> = new Set(MARKET_PACKAGE_NAMES)

/**
 * This build IS the intranet edition: the catalog comes from MySQL and the
 * public internet is never a fallback — not even before intranet.env is in
 * place. An unconfigured edition reports the missing setup instead of
 * spending a minute fetching catalogs an offline machine cannot reach.
 * The public edition (upstream `dshmarket`) builds with its own name and
 * keeps the public behavior.
 */
export const IS_INTRANET_EDITION = MARKET_PACKAGE_NAME === 'dshmarket-intranet'
