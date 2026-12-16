/**
 * Identifiers, human text and plugins for Codama v2 nodes.
 */
import type { V2Node, V2Text } from './types'

/** Plain text of a `docs` / message / label value (string or textNode). */
export function textOf(t: V2Text | string[] | undefined | null): string {
  if (t == null) return ''
  if (typeof t === 'string') return t
  if (Array.isArray(t)) return t.filter((x) => typeof x === 'string').join('\n') // tolerate v1-style arrays
  if (typeof t === 'object' && typeof (t as any).content === 'string') return (t as any).content
  return ''
}

/** `docs` split into lines — the shape v1/Anchor responses already use. */
export function docsLines(t: V2Text | string[] | undefined | null): string[] {
  const s = textOf(t)
  return s ? s.split('\n') : []
}

/** Translations attached to a textNode via `i18n.<lang>` plugins: { es: "...", ... }. */
export function textTranslations(t: V2Text | undefined | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!t || typeof t !== 'object') return out
  for (const p of (t as any).plugins ?? []) {
    if (typeof p?.namespace === 'string' && p.namespace.startsWith('i18n.') && typeof p.payload === 'string') {
      out[p.namespace.slice('i18n.'.length)] = p.payload
    }
  }
  return out
}

/**
 * camelCase form of an identifier. The spec forbids two identifiers in one scope
 * with the same camelCase form, so comparing these forms is a safe alias match
 * (`transfer_tokens` ≡ `transferTokens` ≡ `TransferTokens`).
 */
export function camelForm(id: string): string {
  const parts = String(id)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase())
  return parts.map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1))).join('')
}

/** Find a node by identifier: exact match first, then a unique camelCase-form match. */
export function findByIdentifier<T extends { identifier: string }>(list: T[] | undefined | null, name: string): T | undefined {
  if (!Array.isArray(list) || typeof name !== 'string') return undefined
  const exact = list.find((n) => n?.identifier === name)
  if (exact) return exact
  const target = camelForm(name)
  const matches = list.filter((n) => typeof n?.identifier === 'string' && camelForm(n.identifier) === target)
  return matches.length === 1 ? matches[0] : undefined
}

/** Read `obj[identifier]`, accepting any key with the same camelCase form. */
export function getByIdentifier(obj: Record<string, any> | null | undefined, identifier: string): { found: boolean; value: any } {
  if (!obj || typeof obj !== 'object') return { found: false, value: undefined }
  if (Object.prototype.hasOwnProperty.call(obj, identifier)) return { found: true, value: obj[identifier] }
  const target = camelForm(identifier)
  const keys = Object.keys(obj).filter((k) => camelForm(k) === target)
  if (keys.length === 1) return { found: true, value: obj[keys[0]] }
  return { found: false, value: undefined }
}

// ─── Plugins ──────────────────────────────────────────────────────────────────

export function getPlugins(node: V2Node | null | undefined, namespace: string): unknown[] {
  return (node?.plugins ?? []).filter((p) => p?.namespace === namespace).map((p) => p.payload)
}

export interface ResolverInfo {
  name: string
  dependsOn: string[]
  docs: string
}

/** `codama.resolver` plugin on a node, if any. */
export function getResolver(node: V2Node | null | undefined): ResolverInfo | null {
  const payload = getPlugins(node, 'codama.resolver')[0] as any
  if (!payload || typeof payload.name !== 'string') return null
  return {
    name: payload.name,
    dependsOn: Array.isArray(payload.dependsOn) ? payload.dependsOn.filter((d: unknown) => typeof d === 'string') : [],
    docs: textOf(payload.docs),
  }
}

/** Plugins other than the official `codama.*` ones and `i18n.*`, for pass-through metadata. */
export function customPlugins(node: V2Node | null | undefined): Array<{ namespace: string; payload?: unknown }> {
  return (node?.plugins ?? [])
    .filter((p) => typeof p?.namespace === 'string' && !p.namespace.startsWith('codama.') && !p.namespace.startsWith('i18n.'))
    .map((p) => (p.payload === undefined ? { namespace: p.namespace } : { namespace: p.namespace, payload: p.payload }))
}
