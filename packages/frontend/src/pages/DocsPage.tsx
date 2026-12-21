import { useLocation } from 'react-router-dom'
import { DocsLayout } from '@/ui/DocsLayout'
import MarkdownDoc from '../components/MarkdownDoc'
import { DOC_PAGES, tocFromMarkdown } from '../content/docs/registry'
import NotFound from './NotFound'

/** Renders the registry entry for the current /docs path. */
export default function DocsPage(): JSX.Element {
  const { pathname } = useLocation()
  const path = pathname.replace(/\/+$/, '') || '/docs'
  const page = DOC_PAGES.find((p) => p.path === path)
  if (!page) return <NotFound />
  return (
    <DocsLayout title={page.title} description={page.description} toc={tocFromMarkdown(page.content)}>
      <MarkdownDoc content={page.content} />
    </DocsLayout>
  )
}
