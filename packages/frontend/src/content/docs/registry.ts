/**
 * Every documentation page: URL, title, description, sidebar section and markdown.
 * The list lives in pages.json so the worker can serve the same pages over MCP
 * (packages/worker/scripts/gen-docs.ts). A new page = one markdown file + one pages.json entry,
 * then `bun run --cwd packages/worker gen:docs`.
 */
import manifest from './pages.json'

export type DocSection = 'Start' | 'REST API' | 'Agents' | 'Tools' | 'Guides'

export interface DocPage {
  /** Stable id, also used by the MCP read_docs tool, e.g. api/build */
  slug: string
  /** URL path, e.g. /docs/api/build */
  path: string
  /** Sidebar label */
  label: string
  title: string
  description: string
  section: DocSection
  content: string
}

const files = import.meta.glob('./*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

export const DOC_SECTIONS = manifest.sections as DocSection[]

export const DOC_PAGES: DocPage[] = manifest.pages.map(({ file, ...page }) => {
  const content = files[`./${file}`]
  if (content === undefined) throw new Error(`docs: ${file} listed in pages.json but missing`)
  return { ...page, section: page.section as DocSection, content }
})

/** Same slug rule as components/MarkdownDoc (heading ids). Inline code / links are reduced to their text. */
export function headingSlug(text: string): string {
  return text
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]/g, '')
}

/** `## ` headings outside fenced code blocks → table of contents. */
export function tocFromMarkdown(md: string): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = []
  let fenced = false
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) out.push({ id: headingSlug(m[1]), label: m[1].replace(/`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') })
  }
  return out
}
