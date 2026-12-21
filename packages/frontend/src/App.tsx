import { useEffect } from 'react'
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom'
import Layout from '@/components/Layout'
import DocsShell from '@/components/DocsShell'
import Home from '@/pages/Home'
import Dashboard from '@/pages/Dashboard'
import Explorer from '@/pages/Explorer'
import Flows from '@/pages/Flows'
import ProjectDetail from '@/pages/ProjectDetail'
import AuthCallback from '@/pages/AuthCallback'
import AuthError from '@/pages/AuthError'
import NotFound from '@/pages/NotFound'
import Analytics from '@/pages/Analytics'
import Lists from '@/pages/Lists'
import Updates from '@/pages/Updates'
import Sync from '@/pages/Sync'
import Simulator from '@/pages/Simulator'
import DocsPage from '@/pages/DocsPage'
import { DOC_PAGES } from '@/content/docs/registry'
import { ToastProvider } from '@/components/Toast'
import { useAuthStore } from '@/store/auth'

function App(): JSX.Element {
  const initialize = useAuthStore((s) => s.initialize)

  useEffect(() => {
    initialize()
  }, [initialize])

  return (
    <ToastProvider>
      <Router>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Home />} />
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/explorer" element={<Explorer />} />
            <Route path="/flows" element={<Flows />} />
            <Route path="/simulator" element={<Simulator />} />
            <Route path="/project/:programId" element={<ProjectDetail />} />
            <Route path="/auth/callback" element={<AuthCallback />} />
            <Route path="/auth/error" element={<AuthError />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/lists" element={<Lists />} />
            <Route path="/updates" element={<Updates />} />
            <Route path="/sync" element={<Sync />} />
            <Route path="*" element={<NotFound />} />
          </Route>
          <Route element={<DocsShell />}>
            {DOC_PAGES.map((p) => (
              <Route key={p.path} path={p.path} element={<DocsPage />} />
            ))}
          </Route>
        </Routes>
      </Router>
    </ToastProvider>
  )
}

export default App
