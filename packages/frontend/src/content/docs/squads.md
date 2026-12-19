## What it does

[Squads](https://squads.so) multisigs keep funds in a **vault**, a PDA owned by the Squads v4 program. A vault can't sign an ordinary transaction. Anything it does has to start as a **proposal**: a member submits the instructions, the other members vote, and once the threshold is reached the proposal is executed.

Orquestra builds that proposal for you. You build an instruction the way you normally would: an API call, an MCP tool, a flow or an AI agent. The only difference is that you use the **vault** as the authority. Orquestra then wraps it into one unsigned transaction that **any member wallet** can sign, including Phantom, Solflare, Backpack, a hardware wallet or `signer-mcp`. When that transaction lands, the proposal appears in the Squads app, where the other members approve and execute it.

```text
build instruction (authority = vault)
        │
        ▼
propose_to_squads / squads.propose@1
        │   vault_transaction_create  → stores the instructions under the next index
        │   proposal_create           → opens voting
        │   proposal_approve          → optional: the member's own vote
        ▼
one unsigned transaction (base58 + base64) → a member signs → proposal is live in Squads
```

**Nothing moves when the member signs.** The member's transaction only *creates* the proposal. The vault pays out after the multisig's own threshold approves and someone with Execute permission runs it. Orquestra never signs anything, and an AI agent using these tools can only *propose*.

## Before you start

- A **Squads v4** multisig. The program is `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, at the same address on mainnet and devnet.
- The **multisig address**. This is the multisig account, not the vault. In the Squads app it's under Settings.
- A **member wallet** with the **Initiate** permission. It signs the proposal transaction and pays its fees and the rent for the new proposal accounts. If the multisig has a rent collector set, that rent can be reclaimed later. `autoApprove` also needs the **Vote** permission.
- The **vault address**. Get it from `get_squads_multisig`, or derive it from seeds `["multisig", multisig, "vault", u8 index]` under the Squads program. The main vault is index `0`.

## Option 1: MCP (AI agents)

Two tools on the main Orquestra MCP server (`/mcp`):

| Tool | What it does |
| --- | --- |
| `get_squads_multisig` | Members and their permissions, threshold, time lock, next transaction index, and the vault address with its SOL balance. |
| `propose_to_squads` | Takes the unsigned transaction from `build_instruction` (or raw instructions) and returns the member's proposal transaction in base58 and base64, after checking membership and preflighting both the inner instructions and the member transaction. |

A typical agent run:

1. `get_squads_multisig({ multisig })` returns the vault address and confirms the member can propose.
2. `build_instruction({ projectId, instruction, accounts: { authority: <vault>, ... }, feePayer: <vault>, ... })` builds the instruction. Every account that has to *sign* must be the vault.
3. `propose_to_squads({ multisig, member, transaction: <build_instruction output>, memo, autoApprove })` returns the proposal transaction.
4. The member signs and sends it with their wallet or `signer-mcp`.

Try this prompt:

```text
Using Orquestra, propose a transfer of 0.5 SOL from the vault of Squads multisig <MULTISIG>
to <RECIPIENT>. I'm member <MY_WALLET>. Approve it with my vote and give me the base58
transaction to sign.
```

`propose_to_squads` inputs:

| Field | Description |
| --- | --- |
| `multisig` | Squads v4 multisig account (not the vault). |
| `member` | Member wallet with Initiate permission. It's the only signer of the returned transaction. |
| `transaction` | Unsigned transaction whose instructions the vault should run: legacy, v0 (its lookup tables are resolved and reused) or v1. Pass this or `instructions`. |
| `encoding` | Encoding of `transaction`: `base58` or `base64`. Detected when omitted. |
| `instructions` | Alternative to `transaction`: a list of `{ programId, keys, data (base64) }`. |
| `vaultIndex` | Vault index. Detected when omitted: the vault that signs the instructions (or pays the source transaction), else `0`. |
| `memo` | Stored with the vault transaction and shown in Squads. |
| `autoApprove` | Also casts the member's approval in the same transaction. Default `false`. |
| `draft` | Creates the proposal as Draft. Default `false`. |
| `lookupTableAddresses` | Existing address lookup tables that compress the proposal. Tables used by `transaction` are added automatically. |
| `ephemeralSigners` | Number of Squads ephemeral signers used. Detected automatically by default. |
| `txVersion` | `auto` (default), `v0` or `v1`. `auto` uses v0 when the proposal fits 1232 bytes and Transaction v1 (4096 bytes) otherwise. `v0` keeps every transaction v0, so a large proposal is split into more of them. |
| `strategy` | `auto` (default): one transaction when the proposal fits, otherwise the Squads transaction buffer across several. `single`: never split. `buffer`: always use the buffer. |
| `strict` | `true` returns an error instead of a warning when the inner instructions fail as the vault. Default `false`. |
| `network` / `rpcUrl` | Cluster or RPC override. Default `mainnet-beta`. |

## Option 2: Flows (no code)

The Flow Engine has a `squads.propose@1` node, so any flow can end in a Squads proposal instead of a direct transaction. The ready-made **`squads-sol-transfer`** flow proposes a SOL transfer out of a vault. You give it six fields:

| Input | Description |
| --- | --- |
| `multisig` | Squads multisig account |
| `member` | Proposing member (signs + pays) |
| `recipient` | Where the vault sends SOL |
| `lamports` | Amount (1 SOL = 1,000,000,000) |
| `memo` | Optional, default `Proposed via Orquestra` |
| `autoApprove` | Optional, default `false` |

Run it from the Flow Engine MCP:

```typescript
estimate_flow({
  "slug": "squads-sol-transfer",
  "inputs": {
    "multisig": "<MULTISIG>",
    "member": "<MY_WALLET>",
    "recipient": "<RECIPIENT>",
    "lamports": "500000000"
  },
  "network": "mainnet-beta"
})
```

The result's `tx.transactions[0].unsignedTransactionBase58` is the transaction to sign. `proposal` holds the vault, proposal address, transaction index and the preflight results.

### Propose any transaction: `squads-create-proposal`

**`squads-create-proposal`** is the general version. Give it any unsigned transaction built with the vault as authority, whether it comes from `build_instruction`, another flow or any other tool. The flow does the rest. It detects the encoding and which vault the transaction was built for, and runs every check below. It requires the instructions to succeed as the vault right now. Then it creates the vault transaction and proposal and returns the member transactions in order.

```json
{
  "slug": "squads-create-proposal",
  "inputs": {
    "multisig": "BzDigxXFwafDA9HUd2JCM7PbG7Ha9v5xKqh6urTrKMSc",
    "member": "<member wallet>",
    "transaction": "<unsigned transaction, vault as authority>"
  }
}
```

Three inputs are required. The rest have sensible defaults:

| Input | Default | Meaning |
| --- | --- | --- |
| `multisig` | — | Squads v4 multisig account (not the vault). |
| `member` | — | Proposing member with Initiate permission. Signs every returned transaction. |
| `transaction` | — | Unsigned legacy, v0 or v1 transaction, base58 or base64 (detected). Its lookup tables are reused. The vault is detected from it: the vault that signs its instructions, or else its fee payer. |
| `memo` | summary | Shown in Squads. By default a short summary such as `Orquestra: System, Token (3 ix)`. |
| `autoApprove` | `false` | Also casts the member's vote. |
| `maxTxVersion` | `v0` | `v0` works in every wallet. `v1` packs large proposals into fewer 4096-byte transactions, but the wallet must support Transaction v1. |

`tx.transactions` is the list to sign. Usually there's one. For a large proposal there are several, and `proposal.transactionCount` says how many: sign each one with the member wallet and send them **in order**, waiting for each to confirm. See [Large proposals](#size-and-advanced-options).

### Making any flow propose through Squads

Three changes turn a regular flow into a Squads proposal flow:

1. Derive the vault with `resolve.pda@1`:

   ```json
   { "id": "vault", "type": "resolve.pda@1", "in": {
       "program": "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
       "seeds": ["multisig", { "kind": "pubkey", "value": "$inputs.multisig" }, "vault", { "kind": "u8", "value": "0" }] } }
   ```

2. Use `$vault.address` wherever the flow used the user's wallet as authority or owner, including ATAs: `resolve.ata@1` accepts PDA owners.
3. Before the final `solana.compose_transaction@1`, add `squads.propose@1`. Compose its output with the member as fee payer and with `txVersion` taken from the node, so big proposals switch to Transaction v1 automatically:

   ```json
   { "id": "proposal", "type": "squads.propose@1", "in": {
       "multisig": "$inputs.multisig", "creator": "$inputs.member",
       "instructions": ["$ix.instruction"], "memo": "$inputs.memo" } },
   { "id": "tx", "type": "solana.compose_transaction@1", "in": {
       "feePayer": "$inputs.member", "instructions": "$proposal.instructions",
       "txVersion": "$proposal.recommendedTxVersion", "txConfig": "$proposal.recommendedTxConfig",
       "encoding": "base58" } }
   ```

   `recommendedTxConfig` is `null` except for large v1 proposals, where it asks for the larger heap Squads needs.

`solana.compose_transaction@1` takes `encoding: "base58"` and then adds `unsignedTransactionBase58` next to the base64 `unsignedTransaction`. This works in every flow, not only Squads ones.

## Signing the result

Each member transaction is an ordinary unsigned transaction with a single signer, the member. It's v0 for normal proposals and Transaction v1 for big ones when v1 is allowed. When there are several, send them in the order given and wait for each one to confirm before sending the next. Sign it the same way as any Orquestra transaction (see [Sign & Send](/docs/sign-and-send)): decode it, refresh the blockhash if it's older than about a minute, sign and send. When it confirms, the proposal appears in the Squads app under the multisig's transactions, ready for the other members.

## Checks Orquestra runs

Before returning the transaction, Orquestra:

- confirms the address is a **Squads v4 multisig** account. Passing the vault instead is a common mistake and returns a clear error.
- confirms the member exists and has **Initiate** permission, plus **Vote** when `autoApprove` is on.
- refuses inner instructions that need a signer other than the vault. The usual cause is building with your own wallet as authority, and the error says which key.
- **preflights the inner instructions as the vault** against current chain state. By default a failure comes back as a warning, because a proposal that can't execute is usually a mistake. With `strict` (the default in `squads-create-proposal`) it stops instead and shows the program logs.
- **simulates the member transaction**, which runs the real Squads `VaultTransactionCreate` / `ProposalCreate` / `ProposalApprove` logic. For a multi-transaction proposal, only the first can be simulated up front, because the later ones depend on the earlier ones landing.
- picks a **free transaction-buffer slot** for the member when a buffer is needed.
- uses the multisig's **next transaction index**. If another proposal lands first, the transaction fails cleanly; rebuild it and sign again.

## Size and advanced options

- **Big proposals.** Nearly all of the member transaction is the stored inner message. Up to 1232 bytes it's one v0 transaction. Above that, with v1 allowed, it's one **Transaction v1** (SIMD-0385, 4096 bytes). Sign v1 from base58 or base64, but send it with base64, because RPC providers cap base58 at 1232 bytes.
- **Large proposals (transaction buffer).** When the proposal doesn't fit one transaction, Orquestra uses the Squads **transaction buffer**: the first transaction creates a buffer holding part of the inner message, the next ones extend it, and the last one creates the vault transaction from the buffer and opens the proposal. The buffer commits to the message's size and SHA-256 hash, so the proposal can only be created from exactly the instructions you reviewed, and the buffer account is closed again in the last step. The inner message can be up to 10,128 bytes: about 9 v0 transactions or 3 v1 transactions at the top end. Send them in order. If one fails midway, rebuild. The half-filled buffer stays in place until it's closed, and Orquestra picks the next free slot.
- **Lookup tables.** Pass `lookupTableAddresses`, or build the source transaction with lookup tables, to store accounts as table indexes. This shrinks the proposal and also the **execute** transaction. The execute transaction only carries accounts, never instruction data, so lookup tables are what matter for proposals that touch many accounts.
- **Ephemeral signers.** Some instructions need a fresh keypair to sign, for example creating a new account. Inside Squads that role goes to an *ephemeral signer*, a PDA the Squads program signs for at execution. `get_squads_multisig({ multisig, ephemeralSigners: n })` lists the addresses for the next proposal. Build with them, and `propose_to_squads` detects them automatically. They're tied to the transaction index, so if another proposal lands first, rebuild.

## Limits

- **Squads v4 only.** v3 and the Squads Smart Account program aren't supported.
- **Inner message**: up to 10,128 bytes, the Squads transaction-buffer maximum. Beyond that, use lookup tables or split the work into several proposals. The vault also has to be able to **execute** the result: the execute transaction carries every account of the inner instructions, so very account-heavy proposals need lookup tables.
- Orquestra's size limits follow the network, so larger packets will apply here too once they're live on mainnet.
- Orquestra only **creates** proposals. Voting by the other members and execution happen in Squads or any v4 client.
