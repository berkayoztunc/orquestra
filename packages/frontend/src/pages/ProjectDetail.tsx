import { useEffect, useState } from 'react'
import { useParams, Link, useNavigate } from 'react-router-dom'
import { ArrowLeftRight, ArrowUpRight, Activity, BadgeCheck, Calendar, CheckCircle2, Clipboard, Clock3, Coins, FileJson, GitBranch, Globe2, Loader2, LockKeyhole, Plug, Share2, Sparkles, UploadCloud, Users, Workflow } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useProjectsStore } from '../store/projects'
import { useToast } from '../components/Toast'
import AddToListButton from '../components/AddToListButton'
import {
  listInstructions,
  getAccounts,
  getErrors,
  getEvents,
  getDocs,
  listAPIKeys,
  createAPIKey,
  deleteAPIKey,
  updateProject,
  updateIDL,
  updateDocs,
  resetDocs,
  getAIAnalysis,
  regenerateAIAnalysis,
  listKnownAddresses,
  addKnownAddress,
  deleteKnownAddress,
  deleteProject,
  listPdaAccounts,
  getProgramMetrics,
  listFlows,
  type ProgramMetrics,
  type FlowSummary,
  inspectIDL,
} from '../api/client'
import { idlKindOf, idlKindLabel } from '../lib/codama-v2-input'
import InstructionExplorer from '../components/InstructionExplorer'
import PDAExplorer from '../components/PDAExplorer'
import AccountDataViewer from '../components/AccountDataViewer'
import ProgramDataQuery from '../components/ProgramDataQuery'
import ExternalApisPanel from '../components/ExternalApisPanel'

const MCP_SERVER_URL = 'https://api.orquestra.dev/mcp'

type Tab = 'instructions' | 'accounts' | 'errors' | 'events' | 'pda' | 'live' | 'programData' | 'docs' | 'addresses' | 'externalApis' | 'settings'

export default function ProjectDetail(): JSX.Element {
  const { programId } = useParams<{ programId: string }>()
  const { selectedProject, loadProjectByProgramId, isLoading, error } = useProjectsStore()
  const { showToast } = useToast()

  const [activeTab, setActiveTab] = useState<Tab>('instructions')
  const [flows, setFlows] = useState<FlowSummary[]>([])
  const [flowsLoading, setFlowsLoading] = useState(true)
  const [instructions, setInstructions] = useState<any>(null)
  const [accounts, setAccounts] = useState<any>(null)
  const [errors, setErrors] = useState<any>(null)
  const [events, setEvents] = useState<any>(null)
  const [docs, setDocs] = useState<string>('')
  const [apiKeys, setApiKeys] = useState<any[]>([])
  const [newKey, setNewKey] = useState<string | null>(null)
  const [pdaData, setPdaData] = useState<any>(null)
  const [tabLoading, setTabLoading] = useState(false)

  // Docs editing state
  const [isEditingDocs, setIsEditingDocs] = useState(false)
  const [editedDocs, setEditedDocs] = useState('')
  const [isCustomDocs, setIsCustomDocs] = useState(false)
  const [isRegeneratingDocs, setIsRegeneratingDocs] = useState(false)
  const [docsViewMode, setDocsViewMode] = useState<'preview' | 'raw'>('preview')
  const [aiAnalysis, setAIAnalysis] = useState<any>(null)
  const [isLoadingAIAnalysis, setIsLoadingAIAnalysis] = useState(false)
  const [aiAnalysisError, setAIAnalysisError] = useState('')

  // Known addresses state
  const [knownAddresses, setKnownAddresses] = useState<any[]>([])
  const [newAddress, setNewAddress] = useState({ label: '', address: '', description: '' })
  const [showAddAddress, setShowAddAddress] = useState(false)

  // Socials editing state
  const [socialsForm, setSocialsForm] = useState<Record<string, string>>({})
  const [isSavingSocials, setIsSavingSocials] = useState(false)

  // IDL reupload state
  const [reuploadIdl, setReuploadIdl] = useState<any | null>(null)
  const [reuploadIdlFileName, setReuploadIdlFileName] = useState('')
  const [reuploadIdlLoading, setReuploadIdlLoading] = useState(false)
  const [reuploadIdlPreview, setReuploadIdlPreview] = useState<{ name: string; instructions: number; accounts: number; kind?: string; error?: string } | null>(null)

  // Delete confirmation state
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [deleteConfirmName, setDeleteConfirmName] = useState('')
  const [deleteError, setDeleteError] = useState('')

  // Activity metrics from Solana Compass
  const [programMetrics, setProgramMetrics] = useState<ProgramMetrics | null>(null)

  // Custom confirm modal state
  const [confirmModal, setConfirmModal] = useState<{
    show: boolean
    title: string
    message: string
    onConfirm: () => void
    confirmText?: string
  } | null>(null)

  const navigate = useNavigate()

  useEffect(() => {
    if (programId) {
      loadProjectByProgramId(programId)
      getProgramMetrics(programId).then(setProgramMetrics).catch(() => {})
    }
  }, [programId, loadProjectByProgramId])

  // Internal project ID from the loaded project (used for all API calls)
  const projectId = selectedProject?.id

  // Document title + OG meta tags. Restores prior values on unmount so the
  // tags don't leak across routes.
  useEffect(() => {
    if (!selectedProject) return
    const name: string = selectedProject.name
    const description: string =
      selectedProject.description ||
      `API, MCP tools, and AI-ready docs for ${name} on Solana — auto-generated from the on-chain Anchor IDL.`
    const url = `${window.location.origin}/project/${selectedProject.program_id}`
    const prevTitle = document.title
    document.title = `${name} — Orquestra`
    const setMeta = (key: string, attr: 'name' | 'property', value: string) => {
      let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`)
      const created = !el
      if (!el) {
        el = document.createElement('meta')
        el.setAttribute(attr, key)
        document.head.appendChild(el)
      }
      const prev = el.content
      el.content = value
      return () => {
        if (created) {
          el?.remove()
        } else if (el) {
          el.content = prev
        }
      }
    }
    const cleanups = [
      setMeta('description', 'name', description),
      setMeta('og:title', 'property', `${name} — Orquestra`),
      setMeta('og:description', 'property', description),
      setMeta('og:url', 'property', url),
      setMeta('og:type', 'property', 'website'),
      setMeta('twitter:card', 'name', 'summary_large_image'),
      setMeta('twitter:title', 'name', `${name} — Orquestra`),
      setMeta('twitter:description', 'name', description),
    ]
    return () => {
      document.title = prevTitle
      cleanups.forEach((fn) => fn())
    }
  }, [selectedProject])

  useEffect(() => {
    if (!projectId) return
    setTabLoading(true)

    const loadTabData = async () => {
      try {
        switch (activeTab) {
          case 'instructions':
            if (!instructions) {
              const data = await listInstructions(projectId)
              setInstructions(data)
            }
            break
          case 'accounts':
          case 'programData':
            if (!accounts) {
              const data = await getAccounts(projectId)
              setAccounts(data)
            }
            break
          case 'errors':
            if (!errors) {
              const data = await getErrors(projectId)
              setErrors(data)
            }
            break
          case 'events':
            if (!events) {
              const data = await getEvents(projectId)
              setEvents(data)
            }
            break
          case 'docs':
            if (!docs) {
              const [data, analysisData] = await Promise.all([
                getDocs(projectId, 'json'),
                getAIAnalysis(projectId).catch((err) => {
                  console.error('Failed to load AI analysis:', err)
                  return { analysis: null }
                }),
              ])
              const docsText = typeof data === 'string' ? data : data.docs || ''
              setDocs(docsText)
              setIsCustomDocs(data.isCustom || false)
              setAIAnalysis(analysisData.analysis)
            }
            break
          case 'addresses': {
            const addrData = await listKnownAddresses(projectId)
            setKnownAddresses(addrData)
            break
          }
          case 'pda':
            if (!pdaData) {
              const data = await listPdaAccounts(projectId)
              setPdaData(data)
            }
            break
          case 'settings':
            if (selectedProject?.isOwner) {
              const keys = await listAPIKeys(projectId)
              setApiKeys(keys)
              // Initialize socials form with current values
              setSocialsForm({
                twitter: selectedProject.socials?.twitter || '',
                discord: selectedProject.socials?.discord || '',
                telegram: selectedProject.socials?.telegram || '',
                github: selectedProject.socials?.github || '',
                website: selectedProject.socials?.website || '',
              })
            }
            break
        }
      } catch (err) {
        console.error('Failed to load tab data:', err)
      }
      setTabLoading(false)
    }

    loadTabData()
  }, [activeTab, projectId, selectedProject])

  // Published Flow Engine recipes targeting this program. The catalog query is a
  // substring match, so re-filter strictly on meta.programs to avoid loose hits.
  useEffect(() => {
    if (!programId) return
    let cancelled = false
    setFlowsLoading(true)
    listFlows({ q: programId })
      .then((result) => {
        if (cancelled) return
        setFlows(result.filter((f) => (f.meta.programs ?? []).includes(programId)))
      })
      .catch(() => {
        if (!cancelled) setFlows([])
      })
      .finally(() => {
        if (!cancelled) setFlowsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [programId])

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-sand-1600" />
      </div>
    )
  }

  if (!selectedProject) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[50vh] gap-6 text-center px-4">
        <div className="w-16 h-16 bg-[#b75000]/10 flex items-center justify-center border border-[#b75000]/20">
          <svg className="w-8 h-8 text-[#b75000]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </div>
        <div>
          <h2 className="text-xl font-bold text-sand-1600 mb-2">Program Not Found</h2>
          <p className="text-sand-1200 text-sm max-w-sm">
            {error || 'This program could not be found. It may not exist or may not have an Anchor IDL on-chain.'}
          </p>
        </div>
        <Link to="/" className="btn-secondary px-6 py-2 text-sm">
          Back to Home
        </Link>
      </div>
    )
  }

  const isSystemProject = selectedProject.user_id === 'system'

  const tabs: { id: Tab; label: string }[] = [
    { id: 'instructions', label: 'Instructions' },
    { id: 'accounts', label: 'Accounts' },
    { id: 'errors', label: 'Errors' },
    { id: 'events', label: 'Events' },
    { id: 'pda', label: 'PDA Finder' },
    { id: 'live', label: 'Live Data' },
    { id: 'programData', label: 'Program Data' },
    { id: 'docs', label: 'Docs' },
    { id: 'addresses', label: 'Addresses' },
    { id: 'externalApis', label: 'External API' },
    ...(!isSystemProject && selectedProject.isOwner ? [{ id: 'settings' as Tab, label: 'Settings' }] : []),
  ]

  const handleGenerateKey = async () => {
    if (!projectId) return
    try {
      const result = await createAPIKey(projectId)
      setNewKey(result.key)
      const keys = await listAPIKeys(projectId)
      setApiKeys(keys)
      showToast('API key generated successfully', 'success')
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to create API key', 'error')
    }
  }

  const handleDeleteKey = (keyId: string) => {
    if (!projectId) return
    setConfirmModal({
      show: true,
      title: 'Delete API Key',
      message: 'This API key will be permanently deleted and stop working immediately.',
      confirmText: 'Delete Key',
      onConfirm: async () => {
        setConfirmModal(null)
        try {
          await deleteAPIKey(projectId, keyId)
          setApiKeys(prev => prev.filter((k) => k.id !== keyId))
          showToast('API key deleted', 'info')
        } catch (err: any) {
          showToast(err.response?.data?.error || 'Failed to delete API key', 'error')
        }
      },
    })
  }

  const handleToggleVisibility = async () => {
    if (!projectId) return
    try {
      await updateProject(projectId, { isPublic: !selectedProject.is_public })
      loadProjectByProgramId(programId!)
      showToast(`Project is now ${!selectedProject.is_public ? 'public' : 'private'}`, 'success')
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to update project', 'error')
    }
  }

  // ── Docs editing handlers ──
  const handleEditDocs = () => {
    setEditedDocs(docs)
    setIsEditingDocs(true)
  }

  const handleSaveDocs = async () => {
    if (!projectId) return
    try {
      await updateDocs(projectId, editedDocs)
      setDocs(editedDocs)
      setIsCustomDocs(true)
      setIsEditingDocs(false)
      showToast('Documentation saved', 'success')
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to save docs', 'error')
    }
  }

  const handleResetDocs = () => {
    if (!projectId) return
    setConfirmModal({
      show: true,
      title: 'Reset Documentation',
      message: 'Reset documentation to auto-generated? Your custom edits will be lost.',
      confirmText: 'Reset',
      onConfirm: async () => {
        setConfirmModal(null)
        try {
          await resetDocs(projectId)
          setDocs('')
          setIsCustomDocs(false)
          setIsEditingDocs(false)
          // Refetch auto-generated docs
          const data = await getDocs(projectId, 'json')
          setDocs(typeof data === 'string' ? data : data.docs || '')
          setIsCustomDocs(data.isCustom || false)
          showToast('Documentation reset to auto-generated', 'info')
        } catch (err: any) {
          showToast(err.response?.data?.error || 'Failed to reset docs', 'error')
        }
      },
    })
  }

  const handleRegenerateDocs = async () => {
    if (!projectId) return

    const doRegenerate = async () => {
      setIsRegeneratingDocs(true)
      try {
        if (isCustomDocs) {
          await resetDocs(projectId)
        }
        const data = await getDocs(projectId, 'json', { refresh: true })
        const docsText = typeof data === 'string' ? data : data.docs || ''
        setDocs(docsText)
        setIsCustomDocs(data.isCustom || false)
        setIsEditingDocs(false)
        setIsLoadingAIAnalysis(true)
        setAIAnalysisError('')
        try {
          const analysisData = await regenerateAIAnalysis(projectId)
          setAIAnalysis(analysisData.analysis)
          showToast('Documentation and AI analysis regenerated', 'success')
        } catch (err: any) {
          setAIAnalysisError(err.response?.data?.error || 'Failed to regenerate AI analysis')
          showToast('Documentation regenerated, but AI analysis failed', 'error')
        }
        setIsLoadingAIAnalysis(false)
      } catch (err: any) {
        showToast(err.response?.data?.error || 'Failed to regenerate docs', 'error')
      }
      setIsRegeneratingDocs(false)
    }

    if (isCustomDocs) {
      setConfirmModal({
        show: true,
        title: 'Regenerate Documentation',
        message: 'You currently use custom docs. Regenerating will discard custom docs and rebuild from the latest IDL. Continue?',
        confirmText: 'Regenerate',
        onConfirm: () => {
          setConfirmModal(null)
          doRegenerate()
        },
      })
      return
    }

    doRegenerate()
  }

  // ── Known addresses handlers ──
  const handleAddAddress = async () => {
    if (!projectId) return
    try {
      await addKnownAddress(projectId, newAddress)
      setNewAddress({ label: '', address: '', description: '' })
      setShowAddAddress(false)
      const addrData = await listKnownAddresses(projectId)
      setKnownAddresses(addrData)
      showToast('Address added successfully', 'success')
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to add address', 'error')
    }
  }

  const handleDeleteAddress = (addressId: string) => {
    if (!projectId) return
    setConfirmModal({
      show: true,
      title: 'Delete Address',
      message: 'This known address will be permanently removed from the project.',
      confirmText: 'Delete',
      onConfirm: async () => {
        setConfirmModal(null)
        try {
          await deleteKnownAddress(projectId, addressId)
          setKnownAddresses(prev => prev.filter((a) => a.id !== addressId))
          showToast('Address deleted', 'info')
        } catch (err: any) {
          showToast(err.response?.data?.error || 'Failed to delete address', 'error')
        }
      },
    })
  }

  // ── Socials handler ──
  const handleSaveSocials = async () => {
    if (!projectId) return
    setIsSavingSocials(true)
    try {
      await updateProject(projectId, { socials: socialsForm })
      await loadProjectByProgramId(programId!)
      showToast('Social links updated', 'success')
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to update social links', 'error')
    }
    setIsSavingSocials(false)
  }

  // ── IDL reupload handlers ──
  const handleReuploadFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setReuploadIdlFileName(file.name)
    const reader = new FileReader()
    reader.onload = (event) => {
      try {
        const json = JSON.parse(event.target?.result as string)
        setReuploadIdl(json)
        const programIx = json.instructions ?? json.program?.instructions
        const programAcc = json.accounts ?? json.program?.accounts
        setReuploadIdlPreview({
          name: json.name || json.metadata?.name || json.program?.name || json.program?.identifier || file.name,
          instructions: Array.isArray(programIx) ? programIx.length : 0,
          accounts: Array.isArray(programAcc) ? programAcc.length : 0,
        })
        // Server-side detection (Anchor / Codama v1 / Codama v2) and validation; best effort.
        inspectIDL(json)
          .then((r) => setReuploadIdlPreview({
            name: r.programName || json.name || file.name,
            instructions: r.instructionCount,
            accounts: r.accountCount,
            kind: `${idlKindLabel(r.kind)}${r.specVersion ? ` · spec ${r.specVersion}` : ''}`,
            error: r.valid ? undefined : r.errors.slice(0, 3).join('; '),
          }))
          .catch(() => undefined)
      } catch {
        showToast('Invalid JSON file. Please upload a valid Anchor or Codama IDL.', 'error')
        setReuploadIdl(null)
        setReuploadIdlFileName('')
        setReuploadIdlPreview(null)
      }
    }
    reader.readAsText(file)
  }

  const handleReuploadIDLSubmit = async () => {
    if (!reuploadIdl || !projectId) return
    setReuploadIdlLoading(true)
    try {
      await updateIDL(projectId, { idl: reuploadIdl })
      showToast('IDL updated successfully. New version created.', 'success')
      setReuploadIdl(null)
      setReuploadIdlFileName('')
      setReuploadIdlPreview(null)
    } catch (err: any) {
      showToast(err.response?.data?.error || 'Failed to update IDL', 'error')
    } finally {
      setReuploadIdlLoading(false)
    }
  }

  // ── Delete project handler ──
  const handleDeleteProject = async () => {
    if (!projectId) return
    setDeleteError('')
    try {
      await deleteProject(projectId, deleteConfirmName)
      setShowDeleteModal(false)
      showToast('Project deleted successfully', 'success')
      navigate('/dashboard')
    } catch (err: any) {
      setDeleteError(err.response?.data?.error || 'Failed to delete project')
    }
  }

  return (
    <div className="space-y-8 px-6 py-10 sm:px-8 sm:py-12">
      {/* Unowned Program Banner */}
      {isSystemProject && (
        <div className="bg-[#b75000]/10 border border-[#b75000]/20 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-[#b75000]/10 flex items-center justify-center border border-[#b75000]/20 flex-shrink-0">
              <svg className="w-5 h-5 text-[#b75000]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
            <div>
              <p className="text-[#b75000] font-medium text-sm">No registered developer</p>
              <p className="text-sand-1200 text-xs mt-0.5">This program was auto-imported from Solana on-chain data. It has no verified developer on Orquestra.</p>
            </div>
          </div>
          <a
            href={`mailto:request@orquestra.dev?subject=${encodeURIComponent(`Developer Request: ${selectedProject.name}`)}&body=${encodeURIComponent(`Program ID: ${selectedProject.program_id}\nProgram Name: ${selectedProject.name}\n\nI would like to request the developer of this program to register on Orquestra.`)}`}
            className="btn-secondary text-sm px-4 py-2 flex items-center gap-2 whitespace-nowrap self-start"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
            Request Developer
          </a>
        </div>
      )}

      {/* Project Header - Modern */}
      <section className="overflow-hidden border border-border-low bg-sand-100">
        <div className="flex flex-col gap-6 p-5 sm:p-6 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 space-y-5">
            {/* Identity: icon, name + status badges, author, description */}
            <div className="flex items-start gap-4 sm:gap-5">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden border border-border-low bg-sand-50 text-2xl font-semibold text-sand-1600 sm:h-20 sm:w-20">
                {selectedProject.icon_url || selectedProject.iconUrl ? (
                  <img src={(selectedProject.icon_url || selectedProject.iconUrl) as string} alt={selectedProject.name} className="h-full w-full object-contain p-1.5" />
                ) : selectedProject.avatar_url ? (
                  <img src={selectedProject.avatar_url} alt={selectedProject.username || selectedProject.name} className="h-full w-full object-cover" />
                ) : (
                  selectedProject.name.charAt(0).toUpperCase()
                )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <h1 className="min-w-0 break-words text-2xl font-semibold tracking-tight text-sand-1600 sm:text-4xl">
                    {selectedProject.name}
                  </h1>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {instructions?.idlStandard && (
                      <span
                        className="inline-flex items-center gap-1 border border-border-low bg-sand-100 px-2 py-0.5 font-mono text-[11px] font-medium text-sand-1500"
                        title={instructions.idlSpecVersion ? `Codama spec ${instructions.idlSpecVersion}` : undefined}
                      >
                        {idlKindLabel(idlKindOf(instructions.idlStandard, instructions.idlSpecVersion))}
                      </span>
                    )}
                    {!selectedProject.is_public && (
                      <span className="inline-flex items-center gap-1 border border-[#b75000]/25 bg-[#b75000]/10 px-2 py-0.5 text-[11px] font-medium text-[#b75000]">
                        <LockKeyhole className="h-3 w-3" /> Private
                      </span>
                    )}
                    {selectedProject.is_verified ? (
                      <span className="inline-flex items-center gap-1 border border-[#b75000]/25 bg-[#b75000]/10 px-2 py-0.5 text-[11px] font-medium text-[#b75000]">
                        <CheckCircle2 className="h-3 w-3" /> Verified Build
                      </span>
                    ) : null}
                    {selectedProject.isVerifiedIdentity ? (
                      <span
                        className="inline-flex items-center gap-1 border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600"
                        title="Program identity verified via Helius"
                      >
                        <BadgeCheck className="h-3 w-3" /> Verified Program
                      </span>
                    ) : null}
                    {selectedProject.provenance?.notice && (
                      <span className="inline-flex items-center gap-1 border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-red-400">
                        Unverified IDL
                      </span>
                    )}
                  </div>
                </div>
                {selectedProject.username && (
                  <p className="mt-1.5 text-sm text-sand-1100">
                    by <span className="text-sand-1300">{selectedProject.username}</span>
                  </p>
                )}
                {selectedProject.description && (
                  <p className="mt-3 max-w-3xl text-sm leading-6 text-sand-1200 sm:text-base">{selectedProject.description}</p>
                )}
              </div>
            </div>

            {selectedProject.provenance?.notice && (
              <div role="alert" className="border-2 border-red-500/70 bg-red-500/10 px-4 py-3 text-sm leading-6 text-red-200">
                <p className="flex items-center gap-2 text-base font-bold uppercase tracking-wide text-red-300">
                  <span aria-hidden="true">⚠</span> Unverified — manually uploaded IDL
                </p>
                <p className="mt-1 font-semibold text-red-100">
                  No on-chain IDL exists for this program. Do not sign transactions built from it unless you trust the uploader.
                </p>
                <p className="mt-1 text-xs text-red-200/90">{selectedProject.provenance.notice}</p>
                <p className="mt-1 text-xs text-red-200/90">
                  Hidden from search and MCP by default; API and MCP callers must pass <code className="font-mono">secure=false</code> to use it.
                </p>
              </div>
            )}

            {/* Program ID + one-line meta */}
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(selectedProject.program_id)
                  showToast('Copied to clipboard', 'success')
                }}
                title="Copy program ID"
                className="group inline-flex min-w-0 max-w-full items-center gap-2.5 border border-border-low bg-sand-50 px-3 py-2 text-left transition-colors hover:border-border-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sand-1600/30"
              >
                <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-sand-1000">Program</span>
                <code className="min-w-0 truncate font-mono text-xs text-sand-1500 sm:text-sm">{selectedProject.program_id}</code>
                <Clipboard className="h-3.5 w-3.5 shrink-0 text-sand-1100 transition-colors group-hover:text-sand-1600" />
              </button>

              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-sand-1100">
                {selectedProject.latestVersion !== undefined && (
                  <>
                    <span className="inline-flex items-center gap-1.5 text-sand-1300">
                      <GitBranch className="h-3.5 w-3.5" />
                      IDL v{selectedProject.latestVersion}
                    </span>
                    <span aria-hidden="true">·</span>
                  </>
                )}
                <span className="inline-flex items-center gap-1.5">
                  <Clock3 className="h-3.5 w-3.5" />
                  Updated {new Date(selectedProject.updated_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                </span>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1.5">
                  <Calendar className="h-3.5 w-3.5" />
                  Created {new Date(selectedProject.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                </span>
              </p>
            </div>

            {/* Metrics: one joined strip instead of four separate boxes */}
            {programMetrics && (
              <div className="grid grid-cols-2 gap-px overflow-hidden border border-border-low bg-border-low sm:grid-cols-4">
                {[
                  { label: '7d Transactions', icon: ArrowLeftRight, value: programMetrics.tx_count_7d.toLocaleString() },
                  { label: '7d Unique Users', icon: Users, value: programMetrics.unique_users_7d.toLocaleString() },
                  { label: '7d Fees (SOL)', icon: Coins, value: programMetrics.fees_sol_7d.toFixed(2) },
                  {
                    label: 'Activity',
                    icon: Activity,
                    value:
                      programMetrics.tx_count_7d > 1_000_000
                        ? 'Very High'
                        : programMetrics.tx_count_7d > 100_000
                          ? 'High'
                          : programMetrics.tx_count_7d > 10_000
                            ? 'Medium'
                            : 'Low',
                  },
                ].map((m) => {
                  const MetricIcon = m.icon
                  return (
                    <div key={m.label} className="bg-sand-50 px-4 py-3">
                      <p className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-sand-1000">
                        <MetricIcon className="h-3.5 w-3.5" />
                        {m.label}
                      </p>
                      <p className="mt-1 font-mono text-xl font-semibold text-sand-1600">{m.value}</p>
                    </div>
                  )
                })}
              </div>
            )}

            {selectedProject.socials && Object.values(selectedProject.socials).some(v => v) && (
              <div className="flex flex-wrap items-center gap-2">
                {selectedProject.socials.twitter && (
                  <a
                    href={selectedProject.socials.twitter.startsWith('http') ? selectedProject.socials.twitter : `https://twitter.com/${selectedProject.socials.twitter.replace('@', '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border border-border-low bg-sand-50 px-3 py-2 text-xs font-medium text-sand-1200 transition-colors hover:border-border-medium hover:text-sand-1600"
                  >
                    Twitter
                  </a>
                )}
                {selectedProject.socials.discord && (
                  <a
                    href={selectedProject.socials.discord.startsWith('http') ? selectedProject.socials.discord : `https://discord.gg/${selectedProject.socials.discord}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border border-border-low bg-sand-50 px-3 py-2 text-xs font-medium text-sand-1200 transition-colors hover:border-border-medium hover:text-sand-1600"
                  >
                    Discord
                  </a>
                )}
                {selectedProject.socials.telegram && (
                  <a
                    href={selectedProject.socials.telegram.startsWith('http') ? selectedProject.socials.telegram : `https://t.me/${selectedProject.socials.telegram.replace('@', '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border border-border-low bg-sand-50 px-3 py-2 text-xs font-medium text-sand-1200 transition-colors hover:border-border-medium hover:text-sand-1600"
                  >
                    Telegram
                  </a>
                )}
                {selectedProject.socials.github && (
                  <a
                    href={selectedProject.socials.github.startsWith('http') ? selectedProject.socials.github : `https://github.com/${selectedProject.socials.github}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border border-border-low bg-sand-50 px-3 py-2 text-xs font-medium text-sand-1200 transition-colors hover:border-border-medium hover:text-sand-1600"
                  >
                    GitHub
                  </a>
                )}
                {selectedProject.socials.website && (
                  <a
                    href={selectedProject.socials.website.startsWith('http') ? selectedProject.socials.website : `https://${selectedProject.socials.website}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border border-border-low bg-sand-50 px-3 py-2 text-xs font-medium text-sand-1200 transition-colors hover:border-border-medium hover:text-sand-1600"
                  >
                    <Globe2 className="h-3.5 w-3.5" />
                    Website
                  </a>
                )}
              </div>
            )}
          </div>

          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row lg:justify-end">
            <AddToListButton projectId={selectedProject.id} variant="header" />
            <button
              onClick={async () => {
                const url = `${window.location.origin}/project/${selectedProject.program_id}`
                try {
                  if (navigator.share) {
                    await navigator.share({
                      title: `${selectedProject.name} — Orquestra`,
                      text: selectedProject.description || `${selectedProject.name} on Orquestra`,
                      url,
                    })
                  } else {
                    await navigator.clipboard.writeText(url)
                    showToast('Share link copied', 'success')
                  }
                } catch {
                  /* user dismissed share sheet */
                }
              }}
              className="inline-flex h-10 items-center justify-center gap-2 border border-border-low bg-sand-50 px-4 text-sm font-medium text-sand-1500 transition-all duration-200 hover:border-border-medium hover:bg-sand-100 hover:text-sand-1600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sand-1600/30"
              title="Share this program"
            >
              <Share2 className="h-3.5 w-3.5" />
              Share
            </button>
          </div>
        </div>
      </section>

      {/* Tabs - Modern */}
      <div
        className="flex gap-1 border-b border-border-low overflow-x-auto"
        role="tablist"
        aria-label="Project sections"
        onKeyDown={(e) => {
          const ids = tabs.map(t => t.id)
          const cur = ids.indexOf(activeTab)
          if (e.key === 'ArrowRight') { e.preventDefault(); setActiveTab(ids[(cur + 1) % ids.length]) }
          else if (e.key === 'ArrowLeft') { e.preventDefault(); setActiveTab(ids[(cur - 1 + ids.length) % ids.length]) }
        }}
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            id={`tab-${tab.id}`}
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`tabpanel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => setActiveTab(tab.id)}
            className={`px-5 py-3 text-sm font-medium transition whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sand-1600/30 focus-visible:ring-inset ${
              activeTab === tab.id
                ? 'text-bg1 bg-sand-1600 border-b-2 border-sand-1600'
                : 'text-sand-1200 hover:text-sand-1600 hover:bg-sand-100'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div
        className="min-h-[300px]"
        role="tabpanel"
        id={`tabpanel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
      >
        {tabLoading ? (
          <div className="flex justify-center py-12">
            <div className="w-8 h-8 rounded-full border-2 border-sand-1200/30 border-t-sand-1600 animate-spin" />
          </div>
        ) : (
          <>
            {/* Instructions Tab */}
            {activeTab === 'instructions' && instructions && (
              <InstructionExplorer
                projectId={projectId!}
                instructions={instructions.instructions || []}
                programId={instructions.programId}
                idlKind={idlKindOf(instructions.idlStandard, instructions.idlSpecVersion)}
              />
            )}

            {/* Accounts Tab */}
            {activeTab === 'accounts' && accounts && (
              <div className="grid gap-4">
                {(accounts.accounts || []).length === 0 ? (
                  <div className="card-static p-8 text-center">
                    <p className="text-sand-1200">No account types defined</p>
                  </div>
                ) : (
                  (accounts.accounts || []).map((acc: any) => (
                    <div key={acc.name} className="card-static p-5">
                      <div className="flex items-center gap-3 mb-3">
                        <div className="w-8 h-8 bg-sand-100 flex items-center justify-center border border-border-low">
                          <svg className="w-4 h-4 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                          </svg>
                        </div>
                        <h3 className="text-lg font-bold text-sand-1600">{acc.name}</h3>
                        <span className="badge bg-sand-100 text-sand-1200 border border-border-low text-xs">
                          {acc.kind}
                        </span>
                      </div>
                      {acc.fields?.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-sand-1100 border-b border-border-low">
                                <th className="text-left py-2 pr-4 font-medium">Field</th>
                                <th className="text-left py-2 pr-4 font-medium">Type</th>
                              </tr>
                            </thead>
                            <tbody>
                              {acc.fields.map((f: any) => (
                                <tr key={f.name} className="border-b border-border-low last:border-0">
                                  <td className="py-2.5 pr-4 font-mono text-sand-1500">{f.name}</td>
                                  <td className="py-2.5 pr-4 text-sand-1200">{f.type}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Errors Tab */}
            {activeTab === 'errors' && errors && (
              <div className="card-static overflow-hidden">
                {(errors.errors || []).length === 0 ? (
                  <div className="p-8 text-center">
                    <p className="text-sand-1200">No custom errors defined</p>
                  </div>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-sand-1100 border-b border-border-low bg-sand-50">
                        <th className="text-left py-3 px-4 font-medium">Code</th>
                        <th className="text-left py-3 px-4 font-medium">Name</th>
                        <th className="text-left py-3 px-4 font-medium">Message</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(errors.errors || []).map((err: any) => (
                        <tr key={err.code} className="border-b border-border-low last:border-0 hover:bg-sand-50">
                          <td className="py-3 px-4 text-sand-1600 font-mono">{err.code}</td>
                          <td className="py-3 px-4 font-mono text-sand-1500">{err.name}</td>
                          <td className="py-3 px-4 text-sand-1200">{err.msg}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* Events Tab */}
            {activeTab === 'events' && events && (
              <div className="grid gap-4">
                {(events.events || []).length === 0 ? (
                  <div className="card-static p-8 text-center">
                    <p className="text-sand-1200">No events defined</p>
                  </div>
                ) : (
                  (events.events || []).map((evt: any) => (
                    <div key={evt.name} className="card-static p-5">
                      <div className="flex items-center gap-3 mb-3">
                        <div className="w-8 h-8 bg-sand-100 flex items-center justify-center border border-border-low">
                          <svg className="w-4 h-4 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                          </svg>
                        </div>
                        <h3 className="text-lg font-bold text-sand-1600">{evt.name}</h3>
                      </div>
                      {Array.isArray(evt.fields) && evt.fields.length > 0 && (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-sand-1100 border-b border-border-low">
                                <th className="text-left py-2 pr-4 font-medium">Field</th>
                                <th className="text-left py-2 pr-4 font-medium">Type</th>
                              </tr>
                            </thead>
                            <tbody>
                              {evt.fields.map((f: any) => (
                                <tr key={f.name} className="border-b border-border-low last:border-0">
                                  <td className="py-2.5 pr-4 font-mono text-sand-1500">{f.name}</td>
                                  <td className="py-2.5 pr-4 text-sand-1200">{f.type}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Docs Tab */}
            {activeTab === 'docs' && (
              <div className="card-static p-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low">
                      <svg className="w-5 h-5 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                      </svg>
                    </div>
                    <div>
                      <h3 className="font-semibold text-sand-1600">
                        {isCustomDocs ? 'Custom Documentation' : 'Generated Documentation'}
                      </h3>
                      {isCustomDocs && (
                        <span className="text-xs text-sand-1200">Edited</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {selectedProject.isOwner && !isEditingDocs && (
                      <button
                        onClick={handleRegenerateDocs}
                        disabled={isRegeneratingDocs}
                        className="btn-secondary text-sm px-4 py-2 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        {isRegeneratingDocs ? 'Regenerating...' : 'Regenerate'}
                      </button>
                    )}
                    {selectedProject.isOwner && !isEditingDocs && (
                      <button
                        onClick={handleEditDocs}
                        className="btn-secondary text-sm px-4 py-2"
                      >
                        Edit
                      </button>
                    )}
                    {selectedProject.isOwner && isCustomDocs && !isEditingDocs && (
                      <button
                        onClick={handleResetDocs}
                        className="text-sm text-yellow-400 hover:text-yellow-300 transition px-3 py-2"
                      >
                        Reset
                      </button>
                    )}
                    {!isEditingDocs && (
                      <button
                        onClick={() => {
                          navigator.clipboard.writeText(docs)
                          showToast('Copied to clipboard', 'success')
                        }}
                        className="btn-secondary text-sm px-4 py-2"
                      >
                        Copy
                      </button>
                    )}
                    {!isEditingDocs && selectedProject.is_public && (
                      <a
                        href={`https://api.orquestra.dev/project/${selectedProject.id}/llms.txt`}
                        className="btn-secondary text-sm px-4 py-2"
                      >
                        LLMs
                      </a>
                    )}
                    {!isEditingDocs && (
                      <div className="flex items-center border border-border-low overflow-hidden text-sm">
                        <button
                          onClick={() => setDocsViewMode('preview')}
                          className={`px-3 py-1.5 transition-colors ${docsViewMode === 'preview' ? 'bg-sand-1600 text-bg1' : 'text-sand-1200 hover:text-sand-1600 hover:bg-sand-100'}`}
                        >
                          Preview
                        </button>
                        <button
                          onClick={() => setDocsViewMode('raw')}
                          className={`px-3 py-1.5 transition-colors ${docsViewMode === 'raw' ? 'bg-sand-1600 text-bg1' : 'text-sand-1200 hover:text-sand-1600 hover:bg-sand-100'}`}
                        >
                          Raw
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                {!isEditingDocs && (
                  <div className="mb-6 border border-border-low bg-sand-50 p-5">
                    <div className="flex flex-col gap-4">
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <div className="w-9 h-9 bg-sand-100 flex items-center justify-center border border-border-low shrink-0">
                            <Sparkles className="w-4 h-4 text-sand-1500" />
                          </div>
                          <div>
                            <h4 className="font-semibold text-sand-1600">AI Analysis</h4>
                            <p className="text-sm text-sand-1200 mt-1">
                              {isLoadingAIAnalysis
                                ? 'Generating analysis from the latest llms.txt...'
                                : aiAnalysis?.shortDescription || 'No AI analysis has been generated yet.'}
                            </p>
                          </div>
                        </div>
                        {aiAnalysis?.modelUsed && (
                          <div className="text-xs text-sand-1100 sm:text-right">
                            <div>{aiAnalysis.modelUsed}</div>
                            {aiAnalysis.generatedAt && (
                              <div>{new Date(aiAnalysis.generatedAt).toLocaleString()}</div>
                            )}
                          </div>
                        )}
                      </div>

                      {aiAnalysisError && (
                        <div className="text-sm text-[#b75000] bg-[#b75000]/5 border border-[#b75000]/20 px-3 py-2">
                          {aiAnalysisError}
                        </div>
                      )}

                      {isLoadingAIAnalysis && (
                        <div className="h-1.5 rounded-full bg-sand-200 overflow-hidden">
                          <div className="h-full w-1/2 bg-sand-1600 animate-pulse" />
                        </div>
                      )}

                      {aiAnalysis?.detailedAnalysis && (
                        <div className="space-y-4">
                          {aiAnalysis.detailedAnalysis.tags?.length > 0 && (
                            <div className="flex flex-wrap gap-2">
                              {aiAnalysis.detailedAnalysis.tags.map((tag: string) => (
                                <span key={tag} className="text-xs text-sand-1500 bg-sand-100 border border-border-low px-2.5 py-1">
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}

                          {aiAnalysis.detailedAnalysis.summary && (
                            <p className="text-sm text-sand-1500 leading-relaxed">
                              {aiAnalysis.detailedAnalysis.summary}
                            </p>
                          )}

                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                            {[
                              ['Instructions', aiAnalysis.detailedAnalysis.instructionCount],
                              ['Accounts', aiAnalysis.detailedAnalysis.accountCount],
                              ['Errors', aiAnalysis.detailedAnalysis.errorCount],
                              ['Events', aiAnalysis.detailedAnalysis.eventCount],
                            ].map(([label, value]) => (
                              <div key={label as string} className="border border-border-low bg-sand-50 px-3 py-2">
                                <div className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100">{label}</div>
                                <div className="text-lg font-semibold text-sand-1600">{value ?? 0}</div>
                              </div>
                            ))}
                          </div>

                          {aiAnalysis.detailedAnalysis.capabilities?.length > 0 && (
                            <div>
                              <h5 className="text-sm font-semibold text-sand-1600 mb-2">Capabilities</h5>
                              <div className="flex flex-wrap gap-2">
                                {aiAnalysis.detailedAnalysis.capabilities.map((item: string) => (
                                  <span key={item} className="text-xs text-sand-1500 bg-sand-100 px-2.5 py-1 border border-border-low">
                                    {item}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {aiAnalysis.detailedAnalysis.keyInstructions?.length > 0 && (
                            <div>
                              <h5 className="text-sm font-semibold text-sand-1600 mb-2">Key Instructions</h5>
                              <div className="space-y-2">
                                {aiAnalysis.detailedAnalysis.keyInstructions.map((item: { name: string; purpose: string }) => (
                                  <div key={item.name} className="text-sm text-sand-1500">
                                    <code className="text-sand-1600 bg-sand-100 px-1.5 py-0.5 border border-border-low">{item.name}</code>
                                    <span className="ml-2">{item.purpose}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {aiAnalysis.detailedAnalysis.integrationNotes?.length > 0 && (
                            <div>
                              <h5 className="text-sm font-semibold text-sand-1600 mb-2">Integration Notes</h5>
                              <ul className="list-disc list-inside space-y-1 text-sm text-sand-1500">
                                {aiAnalysis.detailedAnalysis.integrationNotes.map((item: string) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {aiAnalysis.detailedAnalysis.accountsOverview?.length > 0 && (
                            <div>
                              <h5 className="text-sm font-semibold text-sand-1600 mb-2">Accounts Overview</h5>
                              <ul className="list-disc list-inside space-y-1 text-sm text-sand-1500">
                                {aiAnalysis.detailedAnalysis.accountsOverview.map((item: string) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {aiAnalysis.detailedAnalysis.risks?.length > 0 && (
                            <div>
                              <h5 className="text-sm font-semibold text-sand-1600 mb-2">Risks</h5>
                              <ul className="list-disc list-inside space-y-1 text-sm text-sand-1500">
                                {aiAnalysis.detailedAnalysis.risks.map((item: string) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {isEditingDocs ? (
                  <div>
                    <textarea
                      value={editedDocs}
                      onChange={(e) => setEditedDocs(e.target.value)}
                      className="input w-full h-[500px] font-mono text-sm leading-relaxed resize-y"
                      placeholder="Write your documentation in Markdown..."
                    />
                    <div className="flex justify-end gap-3 mt-4">
                      <button
                        onClick={() => setIsEditingDocs(false)}
                        className="btn-secondary px-4 py-2"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleSaveDocs}
                        className="btn-primary px-4 py-2"
                      >
                        Save Documentation
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="max-h-[600px] overflow-y-auto border border-border-low bg-sand-50 p-5">
                    {docsViewMode === 'raw' ? (
                      <pre className="whitespace-pre-wrap text-sm text-sand-1500 font-mono leading-relaxed">
                        {docs || 'Loading...'}
                      </pre>
                    ) : (
                      <div className="prose prose-sm max-w-none
                        prose-headings:text-sand-1600 prose-headings:font-bold
                        prose-h1:text-2xl prose-h2:text-xl prose-h3:text-lg
                        prose-p:text-sand-1500 prose-p:leading-relaxed
                        prose-a:text-sand-1600 prose-a:no-underline hover:prose-a:underline
                        prose-code:text-sand-1500 prose-code:bg-sand-100 prose-code:px-1.5 prose-code:py-0.5 prose-code:prose-code:text-xs prose-code:font-mono prose-code:before:content-none prose-code:after:content-none
                        prose-pre:bg-sand-50 prose-pre:border prose-pre:border-border-low prose-pre:prose-pre:p-4
                        prose-pre:text-sand-1500 prose-pre:text-sm prose-pre:overflow-x-auto
                        prose-blockquote:border-l-border-medium prose-blockquote:text-sand-1200
                        prose-strong:text-sand-1600 prose-em:text-sand-1200
                        prose-ul:text-sand-1200 prose-ol:text-sand-1200
                        prose-li:marker:text-sand-1100
                        prose-hr:border-border-low
                        prose-table:text-sm
                        prose-th:text-sand-1200 prose-th:border-border-low prose-th:bg-sand-100 prose-th:p-2
                        prose-td:text-sand-1200 prose-td:border-border-low prose-td:p-2">
                        {docs ? (
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{docs}</ReactMarkdown>
                        ) : (
                          <p className="text-sand-1100 text-sm">Loading...</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Addresses Tab */}
            {activeTab === 'addresses' && (
              <div className="space-y-6">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low">
                      <svg className="w-5 h-5 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                      </svg>
                    </div>
                    <h3 className="text-lg font-bold text-sand-1600">Known Addresses</h3>
                  </div>
                  {selectedProject.isOwner && (
                    <button
                      onClick={() => setShowAddAddress(!showAddAddress)}
                      className="btn-primary text-sm px-4 py-2"
                    >
                      {showAddAddress ? 'Cancel' : 'Add'}
                    </button>
                  )}
                </div>

                {showAddAddress && selectedProject.isOwner && (
                  <div className="card-static p-5 space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">Label *</label>
                        <input
                          type="text"
                          value={newAddress.label}
                          onChange={(e) => setNewAddress({ ...newAddress, label: e.target.value })}
                          placeholder="e.g., Program Authority"
                          className="input w-full"
                          maxLength={100}
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">Public Key *</label>
                        <input
                          type="text"
                          value={newAddress.address}
                          onChange={(e) => setNewAddress({ ...newAddress, address: e.target.value })}
                          placeholder="e.g., 11111111111111111111111111111111"
                          className="input w-full font-mono text-sm"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-sm text-sand-1200 mb-2">Description</label>
                      <input
                        type="text"
                        value={newAddress.description}
                        onChange={(e) => setNewAddress({ ...newAddress, description: e.target.value })}
                        placeholder="Optional description"
                        className="input w-full"
                      />
                    </div>
                    <button
                      onClick={handleAddAddress}
                      disabled={!newAddress.label || !newAddress.address}
                      className="btn-primary w-full md:w-auto"
                    >
                      Add Address
                    </button>
                  </div>
                )}

                {knownAddresses.length === 0 ? (
                  <div className="card-static p-8 text-center">
                    <p className="text-sand-1200">No known addresses added yet</p>
                  </div>
                ) : (
                  <div className="grid gap-3">
                    {knownAddresses.map((addr: any) => (
                      <div
                        key={addr.id}
                        className="card-static p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-semibold text-sand-1600">{addr.label}</span>
                          </div>
                          <code className="text-xs font-mono text-sand-1500 break-all block">{addr.address}</code>
                          {addr.description && (
                            <p className="text-sm text-sand-1100 mt-1">{addr.description}</p>
                          )}
                        </div>
                        {selectedProject.isOwner && (
                          <button
                            onClick={() => handleDeleteAddress(addr.id)}
                            className="text-[#b75000] hover:text-[#b75000] text-sm px-3 py-1.5 hover:bg-[#b75000]/10 transition self-start"
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* External API Tab */}
            {activeTab === 'externalApis' && (
              <ExternalApisPanel projectId={projectId!} isOwner={Boolean(selectedProject.isOwner)} />
            )}

            {/* Settings Tab */}
            {activeTab === 'pda' && pdaData && (
              <PDAExplorer
                projectId={projectId!}
                programId={pdaData.programId}
                pdaAccounts={pdaData.pdaAccounts || []}
              />
            )}

            {/* Live Data Tab */}
            {activeTab === 'live' && (
              <AccountDataViewer projectId={projectId!} />
            )}

            {/* Program Data Tab */}
            {activeTab === 'programData' && accounts && (
              <ProgramDataQuery projectId={projectId!} accounts={accounts.accounts || []} />
            )}

            {/* Settings Tab */}
            {activeTab === 'settings' && selectedProject.isOwner && (
              <div className="space-y-6">
                {/* Visibility Toggle */}
                <div className="card-static p-6">
                  <div className="flex items-start gap-4">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low">
                      <svg className="w-5 h-5 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                      </svg>
                    </div>
                    <div className="flex-1">
                      <h3 className="font-bold text-sand-1600 mb-1">Visibility</h3>
                      <p className="text-sand-1200 text-sm mb-4">
                        {selectedProject.is_public
                          ? 'This project is public. Anyone can view the API.'
                          : 'This project is private. Only you can access it.'}
                      </p>
                      <button
                        onClick={handleToggleVisibility}
                        className="btn-secondary text-sm px-4 py-2"
                      >
                        Make {selectedProject.is_public ? 'Private' : 'Public'}
                      </button>
                    </div>
                  </div>
                </div>

                {/* API Keys */}
                <div className="card-static p-6">
                  <div className="flex items-center gap-4 mb-6">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low">
                      <svg className="w-5 h-5 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                      </svg>
                    </div>
                    <div className="flex-1">
                      <h3 className="font-bold text-sand-1600">API Keys</h3>
                      <p className="text-sand-1200 text-sm">Manage your API keys for programmatic access</p>
                    </div>
                    <button
                      onClick={handleGenerateKey}
                      className="btn-primary text-sm px-4 py-2"
                    >
                      Generate
                    </button>
                  </div>

                  {newKey && (
                    <div className="bg-sand-100 border border-border-low p-4 mb-4">
                      <div className="flex items-center gap-2 mb-2">
                        <svg className="w-4 h-4 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                        <p className="text-sand-1500 text-sm font-medium">
                          New API Key (copy now — it won't be shown again):
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 text-xs bg-sand-50 border border-border-low p-3 font-mono break-all text-sand-1500">
                          {newKey}
                        </code>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(newKey)
                            showToast('Copied to clipboard', 'success')
                          }}
                          className="btn-secondary text-sm px-3 py-2"
                        >
                          Copy
                        </button>
                      </div>
                    </div>
                  )}

                  {apiKeys.length === 0 ? (
                    <p className="text-sand-1100 text-sm">No API keys generated yet</p>
                  ) : (
                    <div className="grid gap-3">
                      {apiKeys.map((key: any) => (
                        <div
                          key={key.id}
                          className="flex items-center justify-between bg-sand-50 border border-border-low p-3"
                        >
                          <div className="min-w-0 flex-1">
                            <code className="text-xs font-mono text-sand-1200 block truncate">{key.key}</code>
                            <p className="text-xs text-sand-1100 mt-1">
                              Created: {new Date(key.created_at).toLocaleDateString()}
                              {key.last_used && ` · Last used: ${new Date(key.last_used).toLocaleDateString()}`}
                            </p>
                          </div>
                          <button
                            onClick={() => handleDeleteKey(key.id)}
                            className="text-[#b75000] hover:text-[#b75000] text-sm px-3 py-1.5 hover:bg-[#b75000]/10 transition ml-4"
                          >
                            Delete
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Social Links */}
                <div className="card-static p-6">
                  <div className="flex items-center gap-4 mb-6">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low">
                      <svg className="w-5 h-5 text-sand-1500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                      </svg>
                    </div>
                    <div className="flex-1">
                      <h3 className="font-bold text-sand-1600">Social Links</h3>
                      <p className="text-sand-1200 text-sm">Add social media and website links for your project</p>
                    </div>
                  </div>

                  <div className="grid gap-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">
                          <span className="flex items-center gap-2">
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                              <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                            </svg>
                            Twitter / X
                          </span>
                        </label>
                        <input
                          type="text"
                          value={socialsForm.twitter || ''}
                          onChange={(e) => setSocialsForm({ ...socialsForm, twitter: e.target.value })}
                          placeholder="@username or full URL"
                          className="input w-full"
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">
                          <span className="flex items-center gap-2">
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                              <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286z" />
                            </svg>
                            Discord
                          </span>
                        </label>
                        <input
                          type="text"
                          value={socialsForm.discord || ''}
                          onChange={(e) => setSocialsForm({ ...socialsForm, discord: e.target.value })}
                          placeholder="Invite code or full URL"
                          className="input w-full"
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">
                          <span className="flex items-center gap-2">
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                              <path d="M11.944 0A12 12 0 000 12a12 12 0 0012 12 12 12 0 0012-12A12 12 0 0012 0a12 12 0 00-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 01.171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.479.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
                            </svg>
                            Telegram
                          </span>
                        </label>
                        <input
                          type="text"
                          value={socialsForm.telegram || ''}
                          onChange={(e) => setSocialsForm({ ...socialsForm, telegram: e.target.value })}
                          placeholder="@channel or full URL"
                          className="input w-full"
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-sand-1200 mb-2">
                          <span className="flex items-center gap-2">
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                              <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                            </svg>
                            GitHub
                          </span>
                        </label>
                        <input
                          type="text"
                          value={socialsForm.github || ''}
                          onChange={(e) => setSocialsForm({ ...socialsForm, github: e.target.value })}
                          placeholder="org/repo or full URL"
                          className="input w-full"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-sm text-sand-1200 mb-2">
                        <span className="flex items-center gap-2">
                          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9" />
                          </svg>
                          Website
                        </span>
                      </label>
                      <input
                        type="text"
                        value={socialsForm.website || ''}
                        onChange={(e) => setSocialsForm({ ...socialsForm, website: e.target.value })}
                        placeholder="https://yourproject.com"
                        className="input w-full"
                      />
                    </div>
                    <button
                      onClick={handleSaveSocials}
                      disabled={isSavingSocials}
                      className="btn-primary w-full md:w-auto text-sm px-6 py-2"
                    >
                      {isSavingSocials ? 'Saving...' : 'Save Social Links'}
                    </button>
                  </div>
                </div>

                {/* Update IDL */}
                <div className="card-static p-6">
                  <div className="flex items-start gap-4 mb-4">
                    <div className="w-10 h-10 bg-sand-100 flex items-center justify-center border border-border-low flex-shrink-0">
                      <UploadCloud className="w-5 h-5 text-sand-1500" />
                    </div>
                    <div className="flex-1">
                      <h3 className="font-bold text-sand-1600 mb-1">Update IDL</h3>
                      <p className="text-sand-1200 text-sm">Replace the IDL for this project. A new version will be created and all endpoints will be regenerated.</p>
                    </div>
                  </div>

                  <div className="space-y-4">
                    <label
                      htmlFor="idl-reupload"
                      className="flex items-center gap-3 cursor-pointer w-full border border-dashed border-border-medium hover:border-border-strong bg-sand-50 hover:bg-sand-100 transition p-4"
                    >
                      <FileJson className="w-5 h-5 text-sand-1200 flex-shrink-0" />
                      <span className="text-sm text-sand-1200 truncate flex-1">
                        {reuploadIdlFileName || 'Click to select an IDL JSON file'}
                      </span>
                      <span className="text-xs text-sand-1500 border border-border-medium px-3 py-1 flex-shrink-0">Browse</span>
                    </label>
                    <input
                      type="file"
                      id="idl-reupload"
                      accept=".json"
                      className="hidden"
                      onChange={handleReuploadFileChange}
                    />

                    {reuploadIdlPreview && (
                      <div className="bg-sand-50 border border-border-low p-4 flex flex-wrap gap-4">
                        <div>
                          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-0.5">Program</p>
                          <p className="text-sm font-medium text-sand-1600">{reuploadIdlPreview.name}</p>
                        </div>
                        <div>
                          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-0.5">Instructions</p>
                          <p className="text-sm font-medium text-sand-1600">{reuploadIdlPreview.instructions}</p>
                        </div>
                        <div>
                          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-0.5">Accounts</p>
                          <p className="text-sm font-medium text-sand-1600">{reuploadIdlPreview.accounts}</p>
                        </div>
                        {reuploadIdlPreview.kind && (
                          <div>
                            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-0.5">Format</p>
                            <p className="text-sm font-medium text-sand-1600">{reuploadIdlPreview.kind}</p>
                          </div>
                        )}
                        {reuploadIdlPreview.error && (
                          <p className="basis-full text-xs text-red-400">Invalid IDL: {reuploadIdlPreview.error}</p>
                        )}
                      </div>
                    )}

                    <button
                      onClick={handleReuploadIDLSubmit}
                      disabled={!reuploadIdl || reuploadIdlLoading}
                      className="btn-primary text-sm px-5 py-2 flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {reuploadIdlLoading ? (
                        <><Loader2 className="w-4 h-4 animate-spin" /> Updating...</>
                      ) : (
                        <><UploadCloud className="w-4 h-4" /> Update IDL</>
                      )}
                    </button>
                  </div>
                </div>

                {/* Delete Project */}
                <div className="card-static p-6 border border-[#b75000]/20">
                  <div className="flex items-start gap-4">
                    <div className="w-10 h-10 bg-[#b75000]/10 flex items-center justify-center border border-[#b75000]/20">
                      <svg className="w-5 h-5 text-[#b75000]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </div>
                    <div className="flex-1">
                      <h3 className="font-bold text-[#b75000] mb-1">Danger Zone</h3>
                      <p className="text-sand-1200 text-sm mb-4">
                        Permanently delete this project and all associated data. This action cannot be undone.
                      </p>
                      <button
                        onClick={() => { setShowDeleteModal(true); setDeleteConfirmName(''); setDeleteError('') }}
                        className="bg-[#b75000]/10 border border-[#b75000]/30 text-[#b75000] px-4 py-2 hover:bg-[#b75000]/20 transition text-sm font-medium"
                      >
                        Delete Project
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Flows — published Flow Engine recipes for this program */}
      {!flowsLoading && flows.length > 0 && (
        <section className="mt-12">
          <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
            <div>
              <h2 className="text-lg font-bold text-sand-1600 flex items-center gap-2">
                <Workflow className="h-4 w-4 text-sand-1400" />
                Flows
              </h2>
              <p className="text-sand-1200 text-sm mt-1">
                Published Flow Engine recipes for this program — minimal-input transaction builders you
                can run over MCP.
              </p>
            </div>
            <Link
              to={`/flows?q=${encodeURIComponent(programId ?? '')}`}
              className="text-sm text-sand-1200 hover:text-sand-1600 inline-flex items-center gap-1.5 transition"
            >
              View in catalog
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {flows.map((flow) => (
              <div key={flow.slug} className="card-static flex flex-col gap-3 p-5">
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center border border-border-low bg-sand-100 text-sand-1400">
                    <Workflow className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="truncate font-semibold text-sand-1600">{flow.meta.name}</h3>
                    <p className="truncate font-mono text-xs text-sand-1000">{flow.slug}</p>
                  </div>
                </div>

                <p className="line-clamp-2 text-sm leading-relaxed text-sand-1200">
                  {flow.meta.description || 'No description provided for this flow.'}
                </p>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="border border-sand-1600/20 bg-sand-1600 px-2 py-0.5 font-mono uppercase tracking-[0.1em] text-bg1">
                    {flow.intent}
                  </span>
                  {flow.protocol && (
                    <span className="border border-border-low bg-sand-100 px-2 py-0.5 font-mono uppercase tracking-[0.1em] text-sand-1200">
                      {flow.protocol}
                    </span>
                  )}
                  <span className="border border-border-low bg-sand-50 px-2 py-0.5 font-mono uppercase tracking-[0.1em] text-sand-1100">
                    {flow.tier}
                  </span>
                </div>

                <div className="mt-auto flex items-center justify-between gap-3 border-t border-border-low pt-3 text-xs text-sand-1100">
                  <span className="flex-shrink-0">
                    {Object.keys(flow.inputs).length} input{Object.keys(flow.inputs).length !== 1 ? 's' : ''}
                  </span>
                  <span className="truncate font-mono">{Object.keys(flow.inputs).join(', ') || '—'}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* How to add MCP */}
      <section className="mt-12 border border-sand-1600/20 bg-sand-100">
        <div className="border-b border-sand-1600/15 bg-sand-1600 px-6 py-4 flex items-center gap-3">
          <Plug className="h-4 w-4 text-bg1" />
          <h2 className="text-sm font-bold uppercase tracking-[0.14em] text-bg1">How to add MCP</h2>
        </div>

        <div className="p-6 space-y-6">
          <p className="text-sand-1200 text-sm max-w-2xl">
            Any MCP-compatible AI tool (Claude Code, Claude Desktop, Cursor, VS Code) can talk to
            Orquestra. Add one server with the URL and transport type below — no install, no keys.
          </p>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="bg-bg1 border border-border-low p-4">
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-2">Server URL</p>
              <div className="flex items-center gap-3">
                <code className="text-sm font-mono text-sand-1600 break-all">{MCP_SERVER_URL}</code>
                <button
                  onClick={async () => {
                    await navigator.clipboard.writeText(MCP_SERVER_URL)
                    showToast('MCP URL copied', 'success')
                  }}
                  className="ml-auto inline-flex items-center gap-1.5 border border-border-low px-2.5 py-1.5 text-xs text-sand-1200 hover:border-border-medium hover:text-sand-1600 transition flex-shrink-0"
                  title="Copy MCP server URL"
                >
                  <Clipboard className="h-3.5 w-3.5" />
                  Copy
                </button>
              </div>
            </div>

            <div className="bg-bg1 border border-border-low p-4">
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-sand-1100 mb-2">Transport type</p>
              <p className="text-sm font-mono text-sand-1600 mb-1">http</p>
              <p className="text-sand-1200 text-xs">
                Streamable HTTP — remote server, nothing runs locally. If your client asks for a
                transport, pick <span className="font-mono text-sand-1600">http</span> (some clients
                label it "streamable HTTP" or "remote").
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Link to="/docs/mcp" className="btn-primary text-sm px-5 py-2 inline-flex items-center gap-2">
              MCP setup docs
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
            <span className="text-sand-1100 text-xs">
              Per-client config for Claude Code, Claude Desktop, Cursor and VS Code.
            </span>
          </div>
        </div>
      </section>

      {/* Generic Confirm Modal */}
      {confirmModal?.show && (
        <div className="fixed inset-0 bg-sand-1600/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="card-static p-6 max-w-md w-full border border-border-low">
            <h3 className="text-lg font-bold text-sand-1600 mb-3">{confirmModal.title}</h3>
            <p className="text-sand-1200 text-sm mb-5">{confirmModal.message}</p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setConfirmModal(null)}
                className="btn-secondary px-4 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                onClick={() => confirmModal.onConfirm()}
                className="btn-primary px-4 py-2 text-sm"
              >
                {confirmModal.confirmText ?? 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="fixed inset-0 bg-sand-1600/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="card-static p-6 max-w-md w-full border border-[#b75000]/20">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-[#b75000]/10 flex items-center justify-center border border-[#b75000]/20">
                <svg className="w-5 h-5 text-[#b75000]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </div>
              <h3 className="text-lg font-bold text-sand-1600">Delete Project</h3>
            </div>
            <p className="text-sand-1200 text-sm mb-4">
              This will permanently delete <strong className="text-sand-1600">{selectedProject.name}</strong> and all associated data.
              Type the project name to confirm:
            </p>
            <input
              type="text"
              value={deleteConfirmName}
              onChange={(e) => setDeleteConfirmName(e.target.value)}
              placeholder={selectedProject.name}
              className="input w-full mb-3"
              autoFocus
            />
            {deleteError && (
              <p className="text-[#b75000] text-sm mb-3">{deleteError}</p>
            )}
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setShowDeleteModal(false)}
                className="btn-secondary px-4 py-2"
              >
                Cancel
              </button>
              <button
                onClick={handleDeleteProject}
                disabled={deleteConfirmName !== selectedProject.name}
                className="bg-[#b75000]/10 border border-[#b75000]/30 text-[#b75000] px-4 py-2 hover:bg-[#b75000]/20 transition text-sm font-medium disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Delete Project
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
