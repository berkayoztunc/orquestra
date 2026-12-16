/**
 * Codama spec v2 node shapes — only what Orquestra consumes.
 *
 * Spec: https://github.com/codama-idl/spec (spec.json). v2 IDLs are served as-is:
 * they are never converted to or from v1. Nodes are loosely typed on purpose —
 * the spec is still a release candidate and every node may carry extra optional
 * attributes (e.g. `plugins`), which consumers must tolerate.
 */

/** Any Codama node. */
export interface V2Node {
  kind: string
  plugins?: V2PluginNode[]
  [key: string]: any
}

export interface V2PluginNode {
  kind: 'pluginNode'
  namespace: string
  payload?: unknown
}

/** `docs` / human text: a plain string or a textNode. */
export type V2Text = string | { kind: 'textNode'; content: string; plugins?: V2PluginNode[] }

export type V2TypeNode = V2Node
export type V2ValueNode = V2Node

export interface V2InstructionAccount extends V2Node {
  kind: 'instructionAccountNode'
  identifier: string
  isWritable: boolean
  isSigner: boolean | 'either'
  isOptional?: boolean
  docs?: V2Text
  defaultValue?: V2Node
  accountLink?: V2Node
  display?: V2Node
}

export interface V2RemainingAccounts extends V2Node {
  kind: 'instructionRemainingAccountsNode'
  identifier: string
  isOptional?: boolean
  isSigner?: boolean | 'either'
  isWritable?: boolean
  docs?: V2Text
}

export interface V2Instruction extends V2Node {
  kind: 'instructionNode'
  identifier: string
  docs?: V2Text
  optionalAccountStrategy?: 'omitted' | 'programId'
  accounts: V2InstructionAccount[]
  data?: V2TypeNode
  returnData?: V2TypeNode
  remainingAccounts?: V2RemainingAccounts[]
  discriminators?: V2Node[]
  status?: V2Node
  subInstructions?: V2Instruction[]
  provides?: Array<{ kind: 'providedNode'; identifier: string; node: V2Node }>
  display?: V2Node
}

export interface V2Account extends V2Node {
  kind: 'accountNode'
  identifier: string
  size?: number
  docs?: V2Text
  data: V2TypeNode
  pda?: V2Node
  discriminators?: V2Node[]
}

export interface V2DefinedType extends V2Node {
  identifier: string
  docs?: V2Text
  type: V2TypeNode
}

export interface V2Pda extends V2Node {
  kind: 'pdaNode'
  identifier: string
  docs?: V2Text
  programId?: string
  seeds: V2Node[]
}

export interface V2Error extends V2Node {
  identifier: string
  code: number
  message: V2Text
  docs?: V2Text
}

export interface V2Program extends V2Node {
  kind: 'programNode'
  identifier: string
  publicKey: string
  version: string
  docs?: V2Text
  accounts: V2Account[]
  instructions: V2Instruction[]
  definedTypes: V2DefinedType[]
  pdas: V2Pda[]
  events: Array<V2Node & { identifier: string; data: V2TypeNode; docs?: V2Text; discriminators?: V2Node[] }>
  errors: V2Error[]
  constants: Array<V2Node & { identifier: string; type: V2TypeNode; value: V2ValueNode; docs?: V2Text }>
}

export interface CodamaV2IDL extends V2Node {
  kind: 'rootNode'
  standard: 'codama'
  version: string
  program: V2Program
  additionalPrograms?: V2Program[]
}
