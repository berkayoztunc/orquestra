/**
 * Codama v2 → IdlSummary parts. Same shapes the Anchor / Codama v1 summaries return
 * (so REST, MCP and the frontend keep working), plus additive v2 fields.
 */
import type { CodamaV2IDL, V2Node } from './types'
import { rootCtx } from './codec'
import { bytesToHex } from './bytes'
import { codamaSpecVersion } from './detect'
import { customPlugins, docsLines, textOf, textTranslations } from './text'
import { fieldDisplay, structFieldsOf, typeKindLabel, typeMeta, typeToString } from './describe'
import { describeInstructionArgs, instructionExtras, userFacingAccounts } from './instructions'
import { discriminatorChecks } from './accounts'
import { listPdasV2 } from './pda'

function fieldsOf(type: V2Node | undefined, idl: CodamaV2IDL) {
  const ctx = rootCtx(idl)
  const s = structFieldsOf(type, ctx)
  if (!s) return []
  return s.fields.map((f) => {
    const display = fieldDisplay(f)
    return {
      name: f.identifier as string,
      type: typeToString(f.type),
      docs: docsLines(f.docs),
      ...typeMeta(f.type, s.ctx),
      ...(display?.label ? { label: display.label } : {}),
      ...(display?.valueLabels ? { valueLabels: display.valueLabels } : {}),
    }
  })
}

function describeDiscriminator(checks: ReturnType<typeof discriminatorChecks>): { kind: string; value: string | number | null; bytes: number[] } {
  const first = checks[0]
  if (!first) return { kind: 'none', value: null, bytes: [] }
  if (first.kind === 'size') return { kind: 'size', value: first.size ?? null, bytes: [] }
  const bytes = first.offset === 0 && first.bytes ? Array.from(first.bytes) : []
  if (first.kind === 'field') return { kind: 'field', value: `${first.path}@${first.offset}`, bytes }
  return { kind: 'constant', value: first.bytes ? `0x${bytesToHex(first.bytes)}@${first.offset}` : null, bytes }
}

export function buildCodamaV2SummaryParts(idl: CodamaV2IDL) {
  const ctx = rootCtx(idl)
  const prog = idl.program

  const instructions = (prog.instructions ?? []).map((ix) => {
    const accounts = userFacingAccounts(ix)
    const args = describeInstructionArgs(ix, idl)
    const extras = instructionExtras(ix)
    return {
      name: ix.identifier,
      docs: docsLines(ix.docs),
      accountCount: accounts.length,
      argCount: args.length,
      accounts,
      args,
      returnData: extras.returnData?.type ?? null,
      remainingAccounts: extras.remainingAccounts,
      intent: extras.intent,
      status: extras.status,
      ...(extras.plugins.length ? { plugins: extras.plugins } : {}),
    }
  })

  const instructionDetails = Object.fromEntries((prog.instructions ?? []).map((ix) => {
    const extras = instructionExtras(ix)
    return [ix.identifier, {
      name: ix.identifier,
      docs: docsLines(ix.docs),
      accounts: userFacingAccounts(ix).map((a) => ({ ...a, pda: a.default?.startsWith('pda(') ? a.default : null })),
      args: describeInstructionArgs(ix, idl),
      returnData: extras.returnData?.type ?? null,
      remainingAccounts: extras.remainingAccounts,
      intent: extras.intent,
      status: extras.status,
      ...(extras.plugins.length ? { plugins: extras.plugins } : {}),
    }]
  }))

  const accounts = (prog.accounts ?? []).map((acc) => {
    const disc = describeDiscriminator(discriminatorChecks(acc.discriminators, acc.data, ctx))
    return {
      name: acc.identifier,
      kind: typeKindLabel(acc.data, ctx),
      docs: docsLines(acc.docs),
      discriminator: disc.bytes,
      discriminatorKind: disc.kind,
      discriminatorValue: disc.value,
      size: typeof acc.size === 'number' ? acc.size : null,
      fields: fieldsOf(acc.data, idl).filter((f) => !(acc.discriminators ?? []).some((d: V2Node) => d.kind === 'fieldDiscriminatorNode' && d.path === f.name)),
    }
  })

  const errors = (prog.errors ?? []).map((e) => {
    const translations = textTranslations(e.message)
    return {
      name: e.identifier,
      code: e.code,
      msg: textOf(e.message),
      ...(Object.keys(translations).length ? { translations } : {}),
    }
  })

  const events = (prog.events ?? []).map((e) => ({
    name: e.identifier,
    discriminator: [],
    fields: fieldsOf(e.data, idl).map((f) => ({ name: f.name, type: f.type })),
  }))

  const types = (prog.definedTypes ?? []).map((t) => {
    const kind = typeKindLabel(t.type, ctx)
    return {
      name: t.identifier,
      kind,
      docs: docsLines(t.docs),
      fields: kind === 'struct' ? fieldsOf(t.type, idl).map((f) => ({ name: f.name, type: f.type })) : [],
      ...(kind === 'enum'
        ? { variants: (t.type.variants ?? []).map((v: V2Node) => ({ name: v.identifier, type: v.data ? typeToString(v.data) : null, docs: docsLines(v.docs) })) }
        : {}),
      ...(kind !== 'struct' && kind !== 'enum' ? { type: typeToString(t.type) } : {}),
    }
  })

  const plugins = customPlugins(prog)
  return {
    programName: prog.identifier,
    specVersion: codamaSpecVersion(idl),
    programPlugins: plugins,
    instructions,
    instructionDetails,
    accounts,
    errors,
    events,
    types,
    pdaAccounts: listPdasV2(idl),
  }
}
