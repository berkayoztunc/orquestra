/**
 * Associated Token Accounts (ATA): find the ones a transaction needs but that do not exist yet,
 * and the idempotent instructions that create them.
 *
 * Why: an AI building a swap/transfer passes the user's ATA address, but on a fresh wallet that
 * account is not initialized, so simulation fails with a vague error (AccountNotInitialized, …)
 * and the agent improvises. Orquestra fixes it at the source:
 *   - build_instruction prepends `CreateIdempotent` for missing ATAs (default on, `ensureAtas: false` to opt out);
 *   - the ensure_token_accounts MCP tool checks / creates ATAs up front.
 *
 * Detection is IDL-independent: an account of the instruction is an ATA when it equals
 * ATA(owner, mint, tokenProgram) where owner is a signer of the transaction (the fee payer or
 * another signer — the user's own ATAs are the ones that are missing in practice; vault/pool
 * ATAs owned by PDAs already exist), mint is another account of the instruction, and the token
 * program is one the instruction passes. Pure hashing (≈5 ms per owner and token program); the
 * RPC is only asked (one getMultipleAccounts) when such a candidate exists.
 */
import { PublicKey, TransactionInstruction } from '@solana/web3.js'
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token'
import { getMultipleAccountsRpc, type RpcAccount } from './simulation-diff'
import { isRpcRateLimitedError } from '../utils/rpc-guard'

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const SYSTEM_PROGRAM = '11111111111111111111111111111111'

/** Bounds the hashing: owners × mints × token programs PDA derivations. */
const MAX_OWNERS = 4
const MAX_MINT_CANDIDATES = 48
/** Mints per ensure_token_accounts call. */
export const MAX_ENSURE_MINTS = 10
const MINT_SIZE = 82

const NOT_OWNER_OR_MINT = new Set([
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  ATA_PROGRAM,
  SYSTEM_PROGRAM,
  'ComputeBudget111111111111111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111',
  'Sysvar1nstructions1111111111111111111111111',
])

export interface AtaRef {
  ata: string
  owner: string
  mint: string
  tokenProgram: string
}

export interface AtaStatus extends AtaRef {
  exists: boolean
}

function ataOf(owner: string, mint: string, tokenProgram: string): string | null {
  try {
    return getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(tokenProgram)).toBase58()
  } catch {
    return null
  }
}

/**
 * ATA-shaped accounts of an instruction: ATA(owner, mint) that is also one of its accounts,
 * for owner ∈ signers (fee payer first) and mint ∈ the other accounts. Only token programs the
 * instruction passes are tried.
 */
export function findAtaCandidates(accountPubkeys: string[], owners: string[]): AtaRef[] {
  const present = new Set(accountPubkeys.filter(Boolean))
  const tokenPrograms = [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].filter((p) => present.has(p))
  if (tokenPrograms.length === 0) return []

  const usable = (k: string) => !!k && !NOT_OWNER_OR_MINT.has(k) && !k.startsWith('Sysvar')
  const ownerKeys = [...new Set(owners)].filter(usable).slice(0, MAX_OWNERS)
  const mintKeys = [...present].filter((k) => usable(k) && !ownerKeys.includes(k)).slice(0, MAX_MINT_CANDIDATES)
  const found = new Map<string, AtaRef>()
  for (const owner of ownerKeys) {
    for (const mint of mintKeys) {
      if (owner === mint) continue
      for (const tokenProgram of tokenPrograms) {
        const ata = ataOf(owner, mint, tokenProgram)
        if (ata && ata !== owner && ata !== mint && present.has(ata) && !found.has(ata)) found.set(ata, { ata, owner, mint, tokenProgram })
      }
    }
  }
  return [...found.values()]
}

function isMintOf(acc: RpcAccount | null, tokenProgram: string): boolean {
  if (!acc || acc.owner !== tokenProgram) return false
  const b64 = Array.isArray(acc.data) ? acc.data[0] : ''
  // base64 length → bytes; mints are 82 bytes (Token-2022 mints with extensions are longer)
  const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
  return bytes === MINT_SIZE || (tokenProgram === TOKEN_2022_PROGRAM && bytes > 165)
}

/**
 * Which candidates are missing on chain (one getMultipleAccounts: candidate ATAs + their mints).
 * A candidate counts only when its mint really is a mint of that token program.
 */
export async function missingAtas(rpcUrl: string, candidates: AtaRef[]): Promise<AtaRef[]> {
  if (candidates.length === 0) return []
  const mints = [...new Set(candidates.map((c) => c.mint))]
  const addrs = [...candidates.map((c) => c.ata), ...mints]
  const { accounts } = await getMultipleAccountsRpc(rpcUrl, addrs, 'confirmed')
  const mintAcc = new Map(mints.map((m, i) => [m, accounts[candidates.length + i] ?? null]))
  return candidates.filter((c, i) => accounts[i] == null && isMintOf(mintAcc.get(c.mint) ?? null, c.tokenProgram))
}

/** CreateIdempotent: succeeds whether or not the ATA appeared in the meantime. */
export function createAtaInstruction(payer: string, ref: AtaRef): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(
    new PublicKey(payer),
    new PublicKey(ref.ata),
    new PublicKey(ref.owner),
    new PublicKey(ref.mint),
    new PublicKey(ref.tokenProgram),
  )
}

/**
 * Build step: the create-ATA instructions to prepend to an instruction with these accounts.
 * Fail-open: an RPC problem gives no instructions and a note, never a failed build.
 */
export async function planAtaCreates(
  rpcUrl: string,
  feePayer: string,
  accounts: Array<{ pubkey: string; isSigner: boolean }>,
): Promise<{ creates: AtaRef[]; instructions: TransactionInstruction[]; note: string | null }> {
  const candidates = findAtaCandidates(
    accounts.map((a) => a.pubkey),
    [feePayer, ...accounts.filter((a) => a.isSigner).map((a) => a.pubkey)],
  )
  if (candidates.length === 0) return { creates: [], instructions: [], note: null }
  try {
    const creates = await missingAtas(rpcUrl, candidates)
    return {
      creates,
      instructions: creates.map((c) => createAtaInstruction(feePayer, c)),
      note: creates.length ? `Added ${creates.length} create-ATA instruction(s) for token accounts that do not exist yet (pass ensureAtas: false to skip).` : null,
    }
  } catch (err) {
    if (!isRpcRateLimitedError(err)) console.warn(`[ata] existence check failed: ${err instanceof Error ? err.message : String(err)}`)
    return { creates: [], instructions: [], note: 'Could not check whether the token accounts (ATAs) exist; none were added.' }
  }
}

/**
 * ensure_token_accounts: status of owner's ATA for each mint. The token program comes from
 * the mint account's owner (Token or Token-2022). Two RPC calls at most.
 */
export async function checkTokenAccounts(
  rpcUrl: string,
  owner: string,
  mints: string[],
): Promise<{ accounts: AtaStatus[]; unknownMints: string[] }> {
  const unique = [...new Set(mints)].slice(0, MAX_ENSURE_MINTS)
  const { accounts: mintAccs } = await getMultipleAccountsRpc(rpcUrl, unique, 'confirmed')
  const refs: AtaRef[] = []
  const unknownMints: string[] = []
  unique.forEach((mint, i) => {
    const acc = mintAccs[i]
    const tokenProgram = acc?.owner === TOKEN_PROGRAM || acc?.owner === TOKEN_2022_PROGRAM ? acc.owner : null
    if (!tokenProgram || !isMintOf(acc, tokenProgram)) {
      unknownMints.push(mint)
      return
    }
    const ata = ataOf(owner, mint, tokenProgram)
    if (ata) refs.push({ ata, owner, mint, tokenProgram })
  })
  if (refs.length === 0) return { accounts: [], unknownMints }
  const { accounts: ataAccs } = await getMultipleAccountsRpc(rpcUrl, refs.map((r) => r.ata), 'confirmed')
  return { accounts: refs.map((r, i) => ({ ...r, exists: ataAccs[i] != null })), unknownMints }
}

/**
 * Hint for a failed simulation whose logs point at an uninitialized / missing account,
 * so an agent creates the token account instead of improvising.
 */
export function missingAccountHint(logs: string[] | null | undefined): string | null {
  const text = (logs ?? []).join('\n')
  if (!/AccountNotInitialized|account not initialized|AccountNotFound|could not find account|InvalidAccountData|invalid account data|owner does not match|IncorrectProgramId/i.test(text)) return null
  return (
    'The simulation failed on an account that may not exist yet. If it is a token account (ATA), call ensure_token_accounts ' +
    '(owner + mints) and sign the returned transaction first, or rebuild with build_instruction (ensureAtas is on by default ' +
    'and prepends the create-ATA instructions when the ATA is one of the instruction accounts).'
  )
}
