import { DocsLayout } from '@/ui/DocsLayout'
import MarkdownDoc from '../components/MarkdownDoc'
import content from '../content/docs/flow-engine.md?raw'

export default function FlowEngine(): JSX.Element {
  return (
    <DocsLayout
      title="Flow Engine"
      description="Ready-made transaction recipes: a few inputs in, a simulated unsigned transaction out."
      toc={['What is a flow', 'Connect', 'Run a flow', 'Build your own', 'Transaction format', 'When something fails']}
    >
      <MarkdownDoc content={content} />
    </DocsLayout>
  )
}
