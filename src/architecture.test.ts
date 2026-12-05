import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The layering of docs/architecture.md, checked: each file imports only files below it, the core
 * needs nothing but Node, and the AWS library and Vitest stay in their own entry points.
 */
const LAYER: Record<string, number> = {
  'store.ts': 0,
  'owner.ts': 0,
  'disk.ts': 1,
  's3.ts': 1,
  's3config.ts': 1,
  'gcs.ts': 1,
  'gcs-entry.ts': 5,
  'encoded.ts': 1,
  'timed.ts': 1,
  'check.ts': 1,
  'cache.ts': 2,
  'documents.ts': 3,
  'journal.ts': 4,
  'docstore.ts': 5,
  'testing/stores.ts': 2,
  'testing/conformance.ts': 2,
  'testing/index.ts': 5,
  's3-entry.ts': 5,
  'index.ts': 5,
}
const PACKAGES: Record<string, string[]> = { '@aws-sdk/client-s3': ['s3.ts', 's3config.ts'], vitest: ['testing/conformance.ts'] }

const files = (dir: string, under = ''): string[] =>
  readdirSync(join(dir, under), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(dir, `${under}${e.name}/`) : [under + e.name]))
const importsOf = (source: string) => [...source.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] ?? m[2])

function violations(all: { path: string; source: string }[]) {
  const out: string[] = []
  for (const { path, source } of all) {
    if (path.endsWith('.test.ts')) continue // tests may import anything of the library
    if (!(path in LAYER)) out.push(`${path} has no layer: add it to LAYER and to docs/architecture.md`)
    for (const spec of importsOf(source)) {
      if (spec.startsWith('node:')) continue
      if (!spec.startsWith('.')) {
        if (!PACKAGES[spec]?.includes(path)) out.push(`${path} imports ${spec}`)
        continue
      }
      const target = join(path, '..', spec).replace(/\.js$/, '.ts')
      if (!(target in LAYER)) out.push(`${path} imports ${spec}, which is not a file of the library`)
      else if (LAYER[target] >= (LAYER[path] ?? 0) && !(LAYER[path] === 5)) out.push(`${path} imports ${spec}: a file imports only files below it`)
    }
  }
  return out
}

describe('the architecture', () => {
  const all = files('src').filter((p) => p.endsWith('.ts')).map((path) => ({ path, source: readFileSync(join('src', path), 'utf8') }))

  it('holds for the real code', () => {
    expect(all.length).toBeGreaterThan(12)
    expect(violations(all)).toEqual([])
  })

  it('bites', () => {
    const one = (path: string, source: string) => violations([{ path, source }])
    expect(one('store.ts', "import { DocCache } from './cache.js'")).toHaveLength(1)
    expect(one('cache.ts', "import { Documents } from './documents.js'")).toHaveLength(1)
    expect(one('documents.ts', "import type { Journal } from './journal.js'")).toHaveLength(1)
    expect(one('cache.ts', "import { S3Client } from '@aws-sdk/client-s3'")).toHaveLength(1)
    expect(one('documents.ts', "import { z } from 'zod'")).toHaveLength(1)
    expect(one('journal.ts', "export { expect } from 'vitest'")).toHaveLength(1)
    expect(one('disk.ts', "import { x } from '../../app/src/x.js'")).toHaveLength(1)
    expect(one('new.ts', '')).toHaveLength(1)
    expect(one('journal.ts', "import { Documents } from './documents.js'\nimport { createHash } from 'node:crypto'")).toEqual([])
  })
})
