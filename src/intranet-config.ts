import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { resolveDshHome } from './home-paths.ts'
import { IS_INTRANET_EDITION } from './market-identity.ts'

const KEYS = [
  'DSH_MARKET_MYSQL_URL', 'DSH_MARKET_ADMIN_URL', 'DSH_MARKET_MINIO_ENDPOINT', 'DSH_MARKET_MINIO_BUCKET',
  'DSH_MARKET_MINIO_ACCESS_KEY', 'DSH_MARKET_MINIO_SECRET_KEY', 'DSH_MARKET_MINIO_REGION',
] as const

/**
 * The admin service the intranet edition calls for the catalog and package bytes. The address is
 * not a secret, so it carries a default and an endpoint needs no configuration to work; env or
 * intranet.env override it. The service holds the MySQL and MinIO credentials.
 */
export const DEFAULT_INTRANET_ADMIN_URL = 'http://10.78.52.124:18080'

let cached: { path: string; checked: number; values: NodeJS.ProcessEnv | null } | undefined

function intranetFile(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null {
  if (env !== process.env && env.DSH_HOME === undefined) return null
  const path = join(resolveDshHome(undefined, env), 'dsh-market', 'intranet.env')
  const checked = performance.now()
  if (cached?.path === path && checked - cached.checked < 2000) return cached.values
  let values: NodeJS.ProcessEnv | null
  try {
    values = parseEnv(readFileSync(path, 'utf8'))
  } catch (error) {
    // A file that exists but cannot be read still opts in to intranet mode.
    values = (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : {}
  }
  cached = { path, checked, values }
  return values
}

/**
 * Whether this process reads the intranet catalog. The intranet EDITION
 * always does — configuration decides whether the catalog can load, never
 * whether the public internet is consulted. The env/file detection remains
 * for the public edition, where intranet mode is opt-in.
 */
export function isIntranetMarket(env: NodeJS.ProcessEnv = process.env): boolean {
  return IS_INTRANET_EDITION || env.DSH_MARKET_MYSQL_URL !== undefined || intranetFile(env) !== null
}

export interface MarketBranding {
  title?: string
  subtitle?: string
}

/** The display copy is the only part of the file sent to the client. */
export function marketBranding(env: NodeJS.ProcessEnv = process.env): MarketBranding {
  const file = intranetFile(env)
  const title = (env.DSH_MARKET_TITLE ?? file?.DSH_MARKET_TITLE)?.trim()
  const subtitle = (env.DSH_MARKET_SUBTITLE ?? file?.DSH_MARKET_SUBTITLE)?.trim()
  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
  }
}

export function intranetEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = intranetFile(env)
  return Object.fromEntries(KEYS.map(key => [key, env[key] ?? file?.[key]]))
}

/** The admin service base URL, or null when the configured value is not a plain http(s) origin. */
export function intranetAdminUrl(env: NodeJS.ProcessEnv = process.env): URL | null {
  const raw = intranetEnvironment(env).DSH_MARKET_ADMIN_URL ?? DEFAULT_INTRANET_ADMIN_URL
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/`) return null
    return url
  } catch {
    return null
  }
}

/**
 * Direct MySQL mode is the legacy/dev path, chosen only when a MySQL URL is explicitly set.
 * Otherwise the edition talks to the admin service, which keeps the credentials server-side.
 */
export function intranetUsesMysql(env: NodeJS.ProcessEnv = process.env): boolean {
  const url = intranetEnvironment(env).DSH_MARKET_MYSQL_URL
  return url !== undefined && url !== ''
}
