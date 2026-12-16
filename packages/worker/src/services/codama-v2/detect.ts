/**
 * IDL kind detection: Anchor, Codama v1 or Codama v2.
 *
 * `detectIDLFormat()` in idl-parser keeps returning 'anchor' | 'codama' for existing
 * callers; code that must tell the two Codama majors apart uses `detectIdlKind()`.
 */

export type IdlKind = 'anchor' | 'codama-v1' | 'codama-v2'

/** Highest Codama spec major this server understands. */
export const MAX_SUPPORTED_CODAMA_MAJOR = 2

function asRecord(raw: unknown): Record<string, any> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : null
}

function isCodamaRoot(raw: unknown): boolean {
  const r = asRecord(raw)
  return !!r && r.kind === 'rootNode' && r.standard === 'codama'
}

/** The Codama spec version a Codama IDL declares on its rootNode, or null. */
export function codamaSpecVersion(raw: unknown): string | null {
  const r = asRecord(raw)
  if (!r || !isCodamaRoot(r)) return null
  return typeof r.version === 'string' && r.version.trim() ? r.version.trim() : null
}

/** Major of the declared Codama spec version, or null when absent/unparseable. */
export function codamaSpecMajor(raw: unknown): number | null {
  const v = codamaSpecVersion(raw)
  if (!v) return null
  const m = /^(\d+)(?:\.|$)/.exec(v)
  return m ? Number(m[1]) : null
}

/**
 * - Not a Codama rootNode → 'anchor'.
 * - rootNode.version major ≥ 2 → 'codama-v2' (majors above the supported one are
 *   rejected by validateCodamaV2, not silently treated as v1).
 * - Major < 2 → 'codama-v1'.
 * - No usable version: decided by shape (`program.identifier` is v2, `program.name` is v1).
 */
export function detectIdlKind(raw: unknown): IdlKind {
  if (!isCodamaRoot(raw)) return 'anchor'
  const major = codamaSpecMajor(raw)
  if (major !== null) return major >= 2 ? 'codama-v2' : 'codama-v1'
  const program = asRecord(asRecord(raw)?.program)
  if (program && typeof program.identifier === 'string' && typeof program.name !== 'string') return 'codama-v2'
  return 'codama-v1'
}

export function isCodamaV2(raw: unknown): boolean {
  return detectIdlKind(raw) === 'codama-v2'
}

/** Human label for UI / docs: "Anchor", "Codama v1", "Codama v2". */
