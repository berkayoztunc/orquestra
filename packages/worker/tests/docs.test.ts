import { describe, expect, it } from 'bun:test'
import { renderDocsModule } from '../scripts/gen-docs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  absolutizeLinks,
  docsIndexText,
  findDocPage,
  findSection,
  listDocPages,
  searchDocs,
  splitSections,
} from '../src/services/docs'

/** Same rule as the website (packages/frontend/src/content/docs/registry.ts headingSlug). */
function headingSlug(text: string): string {
  return text
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]/g, '')
}

describe('docs served over MCP', () => {
  it('generated module matches the website docs (run `bun run gen:docs` if this fails)', () => {
    const current = readFileSync(join(import.meta.dir, '../src/generated/docs-content.ts'), 'utf8')
    expect(current).toBe(renderDocsModule())
  })

  it('finds pages by slug, path or URL', () => {
    expect(findDocPage('api/build')?.title).toBe('Build Transactions')
    expect(findDocPage('/docs/api/build#missing-token-accounts-atas')?.slug).toBe('api/build')
    expect(findDocPage('https://orquestra.dev/docs/mcp')?.slug).toBe('mcp')
    expect(findDocPage('orquestra://docs/api/simulate')?.slug).toBe('api/simulate')
    expect(findDocPage('/docs')?.slug).toBe('getting-started')
    expect(findDocPage('nope')).toBeUndefined()
  })

  it('splits sections outside code fences and finds them loosely', () => {
    const page = { ...findDocPage('api')!, content: 'intro\n\n## One\na\n```md\n## not a heading\n```\n## Two `code`\nb' }
    expect(splitSections(page.content).map((s) => s.heading)).toEqual(['', 'One', 'Two code'])
    expect(findSection(page, 'two code')?.body).toBe('b')
    expect(findSection(page, 'tw')?.heading).toBe('Two code')
  })

  it('search ranks heading matches and requires every term', () => {
    const hits = searchDocs('missing token accounts')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].slug).toBe('api/build')
    expect(searchDocs('zzqqxx-nothing')).toEqual([])
  })

  it('index lists every page', () => {
    const index = docsIndexText()
    for (const p of listDocPages()) expect(index).toContain(`**${p.slug}**`)
  })

  it('absolutizes site links only', () => {
    expect(absolutizeLinks('[a](/docs/api) [b](https://x.dev/y)')).toBe('[a](https://orquestra.dev/docs/api) [b](https://x.dev/y)')
  })

  it('every internal /docs link points at an existing page and heading', () => {
    const anchors = new Map(
      listDocPages().map((p) => [p.path, new Set(splitSections(p.content).filter((s) => s.heading).map((s) => headingSlug(s.heading)))]),
    )
    // ### headings are valid anchors too
    for (const p of listDocPages()) {
      for (const m of p.content.matchAll(/^###\s+(.+)$/gm)) anchors.get(p.path)!.add(headingSlug(m[1]))
    }
    const broken: string[] = []
    for (const p of listDocPages()) {
      for (const m of p.content.matchAll(/\]\((\/docs[^)\s#]*)(#[^)\s]*)?\)/g)) {
        const path = m[1].replace(/\/$/, '') || '/docs'
        const set = anchors.get(path)
        if (!set) broken.push(`${p.slug}: ${m[0]}`)
        else if (m[2] && !set.has(m[2].slice(1))) broken.push(`${p.slug}: ${m[0]} (no heading)`)
      }
      for (const m of p.content.matchAll(/\]\((#[^)\s]+)\)/g)) {
        if (!anchors.get(p.path)!.has(m[1].slice(1))) broken.push(`${p.slug}: ${m[0]} (no heading)`)
      }
    }
    expect(broken).toEqual([])
  })
})
