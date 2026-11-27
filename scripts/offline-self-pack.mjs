#!/usr/bin/env node
/**
 * Pack the market itself as a self-contained tgz for machines that cannot reach npm.
 *
 *   node scripts/offline-self-pack.mjs [--out file.tgz] [--registry url]
 *
 * The published tgz declares runtime dependencies and pnpm fetches them at
 * install time. This script builds the package, installs its production
 * dependency tree into a staging copy, ships that node_modules inside the
 * archive, and strips `dependencies` from the packed manifest — pnpm then only
 * extracts files and resolves nothing. Peer dependencies stay declared: the
 * dsh runtime provides them. Run on a machine WITH registry access; install
 * the produced tgz on the air-gapped machine with `dsh plugin add`.
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The manifest the offline archive carries: nothing pnpm would resolve or run.
 * @param {object} manifest - The package's own manifest.
 * @returns {object} A copy without dependencies, devDependencies, or lifecycle scripts.
 */
export function offlineManifest(manifest) {
  const { dependencies: _d, devDependencies: _dd, scripts: _s, ...rest } = manifest
  return rest
}

/**
 * The relative paths an offline archive stages: the files whitelist, the manifest,
 * and the root readmes npm pack would include on its own.
 * @param {object} manifest - The package's own manifest.
 * @param {string} root - The package directory to read.
 * @returns {string[]} Existing relative paths, directories included.
 */
export function stageEntries(manifest, root) {
  const wanted = ['package.json', ...(manifest.files ?? [])]
  for (const name of readdirSync(root)) {
    if (/^readme(\..*)?$/iu.test(name)) wanted.push(name)
  }
  return [...new Set(wanted)].filter(name => existsSync(join(root, name)))
}

/**
 * Prove every declared runtime dependency resolves from the staged package,
 * so a missing tree fails the pack rather than the air-gapped install.
 * @param {string} staging - The staged package directory.
 * @param {string[]} deps - Dependency names the original manifest declares.
 * @returns {void}
 */
export function verifyDeps(staging, deps) {
  const require = createRequire(join(staging, 'lib', 'index.js'))
  for (const name of deps) require.resolve(name)
}

function npm(args, cwd, env) {
  const cli = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const result = existsSync(cli)
    ? spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' })
    : spawnSync('npm', args, { cwd, env, encoding: 'utf8', shell: process.platform === 'win32' })
  if (result.status !== 0) {
    const detail = (result.stderr ?? result.stdout ?? '').trim().split('\n').slice(-3).join(' ')
    throw new Error(`npm ${args[0]} failed: ${detail}`)
  }
  return result
}

function tar(args) {
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 1 << 30 })
  if (result.status !== 0) throw new Error(`tar failed: ${(result.stderr ?? '').trim()}`)
  return result.stdout
}

async function main() {
  const args = process.argv.slice(2)
  const opt = (name) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1] }
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const deps = Object.keys(manifest.dependencies ?? {})
  const out = resolve(opt('--out') ?? `${manifest.name}-${manifest.version}-offline.tgz`)
  const registry = opt('--registry')
  const env = registry === null ? process.env : { ...process.env, npm_config_registry: registry }

  npm(['run', 'prepack'], root, env)
  const work = mkdtempSync(join(tmpdir(), 'dshm-selfpack-'))
  const staging = join(work, 'package')
  try {
    mkdirSync(staging)
    for (const name of stageEntries(manifest, root)) cpSync(join(root, name), join(staging, name), { recursive: true })
    if (existsSync(join(root, 'package-lock.json'))) cpSync(join(root, 'package-lock.json'), join(staging, 'package-lock.json'))
    npm(existsSync(join(staging, 'package-lock.json'))
      ? ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']
      : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], staging, env)
    verifyDeps(staging, deps)
    writeFileSync(join(staging, 'package.json'), `${JSON.stringify(offlineManifest(manifest), null, 2)}\n`)
    tar(['-czf', out, '-C', work, 'package'])
    const listing = tar(['-tzf', out])
    if (!listing.includes('package/node_modules/')) throw new Error('the archive carries no node_modules')
    console.error(`wrote ${out}: ${(statSync(out).size / 1024 / 1024).toFixed(1)} MB, ${String(deps.length)} runtime dependencies embedded (${deps.join(', ')})`)
    console.error('install on the air-gapped machine: dsh plugin --profile <profile> add <this file>')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`offline-self-pack: ${error.message}`)
    process.exit(1)
  })
}
