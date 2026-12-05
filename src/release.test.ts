import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** Apps pin released versions and read the changelog to move between them: every version has its entry. */
describe('the version', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
  const changelog = readFileSync('CHANGELOG.md', 'utf8')
  const sections = [...changelog.matchAll(/^## (\S+)$/gm)].map((m) => m[1])

  it('is the newest entry of the changelog', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(sections[0]).toBe(version)
  })

  it('says how to move to it and whether an app can go back', () => {
    const entry = changelog.slice(changelog.indexOf(`## ${version}`)).split(/^## /m)[1]
    expect(entry).toContain('**Moving to this version:**')
    expect(entry).toContain('**Going back:**')
  })

  it('has every version once, newest first', () => {
    const order = (v: string) => v.split('.').map(Number)
    expect(new Set(sections).size).toBe(sections.length)
    for (let i = 1; i < sections.length; i++) {
      const [a, b] = [order(sections[i - 1]), order(sections[i])]
      expect(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).toBeGreaterThan(0)
    }
  })
})
