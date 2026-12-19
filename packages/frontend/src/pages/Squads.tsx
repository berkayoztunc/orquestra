import { DocsLayout } from '@/ui/DocsLayout'
import MarkdownDoc from '../components/MarkdownDoc'
import content from '../content/docs/squads.md?raw'

export default function Squads(): JSX.Element {
  return (
    <DocsLayout
      title="Squads Proposals"
      description="Turn any Orquestra-built instruction into a Squads v4 multisig proposal that any member wallet can sign."
      toc={['What it does', 'Before you start', 'Option 1: MCP (AI agents)', 'Option 2: Flows (no code)', 'Signing the result', 'Checks Orquestra runs', 'Size and advanced options', 'Limits']}
    >
      <MarkdownDoc content={content} />
    </DocsLayout>
  )
}
