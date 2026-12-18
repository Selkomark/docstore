// The package as an app gets it: every entry point loads from dist/ in plain Node (no TypeScript
// loader) and has its type declarations. Run after `npm run build`.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const pkg = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')))
let failed = false
for (const [entry, target] of Object.entries(pkg.exports)) {
  const name = entry === '.' ? pkg.name : `${pkg.name}${entry.slice(1)}`
  const types = fileURLToPath(new URL(`../${target.types}`, import.meta.url))
  try {
    const mod = await import(name)
    if (!existsSync(types)) throw new Error(`no type declarations at ${target.types}`)
    console.log(`ok  ${name}: ${Object.keys(mod).length} exports`)
  } catch (error) {
    failed = true
    console.error(`bad ${name}: ${error.message}`)
  }
}
if (failed) process.exit(1)
