/**
 * Self-contained offline packing (scripts/offline-self-pack.mjs): the manifest
 * the archive carries, what gets staged, and the dependency-resolution proof
 * that fails the pack rather than the air-gapped install.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs script, no types
import { offlineManifest, stageEntries, verifyDeps } from '../scripts/offline-self-pack.mjs'

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dshm-selfpack-'))
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('offlineManifest', () => {
  it('strips what pnpm would resolve or run, keeps the rest', () => {
    const manifest = {
      name: 'dshmarket-intranet',
      version: '1.82.0',
      dependencies: { mysql2: '^3.24.6' },
      devDependencies: { vitest: '^4.1.10' },
      scripts: { prepare: 'npm run build' },
      peerDependencies: { '@deepseek-ai/cordis': '^4.0.1' },
      peerDependenciesMeta: { '@deepseek-ai/dsh-settings': { optional: true } },
      files: ['lib'],
      exports: { '.': './lib/index.js' },
    }
    const packed = offlineManifest(manifest)
    expect(packed.dependencies).toBeUndefined()
    expect(packed.devDependencies).toBeUndefined()
    expect(packed.scripts).toBeUndefined()
    expect(packed.peerDependencies).toEqual(manifest.peerDependencies)
    expect(packed.peerDependenciesMeta).toEqual(manifest.peerDependenciesMeta)
    expect(packed.name).toBe('dshmarket-intranet')
    expect(packed.files).toEqual(['lib'])
    expect(manifest.dependencies).toEqual({ mysql2: '^3.24.6' })
  })
})

describe('stageEntries', () => {
  it('stages the whitelist, the manifest, and root readmes only', () => {
    mkdirSync(join(tmp, 'lib'))
    writeFileSync(join(tmp, 'lib', 'index.js'), '')
    writeFileSync(join(tmp, 'package.json'), '{}')
    writeFileSync(join(tmp, 'README.md'), '')
    writeFileSync(join(tmp, 'README.zh.md'), '')
    writeFileSync(join(tmp, 'secret.env'), '')
    const entries = stageEntries({ files: ['lib', 'missing-dir'] }, tmp)
    expect(entries.sort()).toEqual(['README.md', 'README.zh.md', 'lib', 'package.json'])
  })
})

describe('verifyDeps', () => {
  it('resolves every declared dependency from the staged package', () => {
    mkdirSync(join(tmp, 'lib'), { recursive: true })
    writeFileSync(join(tmp, 'lib', 'index.js'), '')
    mkdirSync(join(tmp, 'node_modules', 'foo'), { recursive: true })
    writeFileSync(join(tmp, 'node_modules', 'foo', 'package.json'), JSON.stringify({ name: 'foo', main: 'index.js' }))
    writeFileSync(join(tmp, 'node_modules', 'foo', 'index.js'), '')
    expect(() => verifyDeps(tmp, ['foo'])).not.toThrow()
    expect(() => verifyDeps(tmp, ['foo', 'absent'])).toThrow()
  })
})
