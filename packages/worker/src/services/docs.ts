/**
 * The website documentation, served to agents (MCP read_docs tool and orquestra://docs/* resources).
 * Content is generated from packages/frontend/src/content/docs — see scripts/gen-docs.ts.
 */
import { DOC_PAGES, type DocPageContent } from '../generated/docs-content'

export const DOCS_SITE = 'https://orquestra.dev'
export const DOCS_RESOURCE_PREFIX = 'orquestra://docs/'

export interface DocSection {
  heading: string
  body: string
}

export function listDocPages(): DocPageContent[] {
  return DOC_PAGES
}

/** Accepts a slug (`api/build`), a site path (`/docs/api/build`) or a full URL. */
export function findDocPage(ref: string): DocPageContent | undefined {
  const s = ref
    .trim()
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(DOCS_RESOURCE_PREFIX, '')
    .replace(/[#?].*$/, '')
    .replace(/^\/?docs\/?/, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
  return DOC_PAGES.find((p) => p.slug === (s || 'getting-started'))
}

/** Site-relative links become absolute so they work outside the website. */
export function absolutizeLinks(md: string): string {
  return md.replace(/\]\((\/[^)\s]*)\)/g, (_m, path: string) => `](${DOCS_SITE}${path})`)
}

/** Splits a page on `## ` headings (ignoring fenced code). The text before the first heading is `''`. */
export function splitSections(md: string): DocSection[] {
  const out: DocSection[] = [{ heading: '', body: '' }]
  let fenced = false
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const m = !fenced && /^##\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) out.push({ heading: m[1].replace(/`/g, ''), body: '' })
    else out[out.length - 1].body += line + '\n'
  }
  return out.map((s) => ({ heading: s.heading, body: s.body.trim() })).filter((s) => s.heading || s.body)
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** Section whose heading matches exactly (case/punctuation-insensitive), else the first that contains the text. */
export function findSection(page: DocPageContent, heading: string): DocSection | undefined {
  const want = norm(heading)
  const sections = splitSections(page.content).filter((s) => s.heading)
  return sections.find((s) => norm(s.heading) === want) ?? sections.find((s) => norm(s.heading).includes(want))
}

export interface DocSearchHit {
  slug: string
  title: string
  heading: string
  snippet: string
  score: number
}

/** Plain term search over sections. Every term must appear; headings weigh more than body text. */
export function searchDocs(query: string, limit = 8): DocSearchHit[] {
  const terms = norm(query).split(' ').filter((t) => t.length > 1)
  if (!terms.length) return []
  const hits: DocSearchHit[] = []
  for (const page of DOC_PAGES) {
    for (const sec of splitSections(page.content)) {
      const head = norm(`${page.title} ${sec.heading}`)
      const body = norm(sec.body)
      if (!terms.every((t) => head.includes(t) || body.includes(t))) continue
      let score = 0
      for (const t of terms) {
        if (head.includes(t)) score += 5
        score += Math.min(body.split(t).length - 1, 5)
      }
      const at = Math.max(0, sec.body.toLowerCase().indexOf(terms[0]) - 60)
      const snippet = sec.body.slice(at, at + 220).replace(/\s+/g, ' ').trim()
      hits.push({ slug: page.slug, title: page.title, heading: sec.heading, snippet, score })
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit)
}

/** The index an agent sees first: every page with its sections. */
export function docsIndexText(): string {
  const lines = ['# Orquestra documentation', '', 'Read a page with read_docs { page: "<slug>" }, one section with { page, section }, or search with { query }.', '']
  let section = ''
  for (const p of DOC_PAGES) {
    if (p.section !== section) {
      section = p.section
      lines.push(`## ${section}`, '')
    }
    const heads = splitSections(p.content)
      .filter((s) => s.heading)
      .map((s) => s.heading)
    lines.push(`- **${p.slug}** — ${p.title}: ${p.description}`)
    if (heads.length) lines.push(`  Sections: ${heads.join(' · ')}`)
  }
  return lines.join('\n')
}

export function docPageText(page: DocPageContent): string {
  return absolutizeLinks(`# ${page.title}\n\n${page.description}\n\nSource: ${DOCS_SITE}${page.path}\n\n${page.content.trim()}\n`)
}
