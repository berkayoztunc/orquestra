Orquestra returns transactions unsigned. Your wallet or backend signer signs them and sends them to Solana. This page shows that last step in TypeScript, Python and Rust.

## Which field to sign

The build response has two similar-looking fields. Only one is a transaction:

| Field | What it is |
| --- | --- |
| `serializedTransaction` | **The unsigned transaction** in Solana wire format, encoded as `encoding` says. Sign this. |
| `transaction` | A JSON summary of the instructions, for display and debugging. Not a transaction — do not sign or send it. |

Ask for `"encoding": "base64"` when you build. It is what the Solana RPC and wallets expect, and it works for every size. See [Build Transactions](/docs/api/build#response).

## Steps

1. **Build** — `POST /api/{projectId}/instructions/{name}/build` with `feePayer` set to the signing wallet and `"simulate": true`. Stop if `simulationError` is not `null`.
2. **Check** — show the user what it does. `POST /api/tx/explain` gives balance changes and risk signals; see [Simulate & Explain](/docs/api/simulate).
3. **Sign** — decode `serializedTransaction` and sign it with every required signer.
4. **Send** — submit it to an RPC and wait for confirmation.

The transaction already carries a recent blockhash fetched by Orquestra (`recentBlockhash`, valid until `lastValidBlockHeight`). Sign and send within about a minute. If it expires (`BlockhashNotFound`), build it again — do not edit the blockhash of a transaction someone else has already reviewed.

## Formats

| `wireFormat.version` | Decode with |
| --- | --- |
| `legacy`, `v0` | `VersionedTransaction` in `@solana/web3.js` 1.x, `solders` or `solana-sdk`; or `@solana/kit` |
| `v1` | `@solana/kit` 8+ only. Older libraries and many wallets cannot read v1 yet. |

## TypeScript

With a browser wallet (`@solana/web3.js` 1.x and wallet-adapter):

```typescript
import { Connection, VersionedTransaction } from "@solana/web3.js";

const API = "https://api.orquestra.dev";

export async function buildSignSend(
  connection: Connection,
  wallet: { publicKey: { toBase58(): string }; signTransaction<T extends VersionedTransaction>(tx: T): Promise<T> },
  projectId: string,
  instruction: string,
  accounts: Record<string, string>,
  args: Record<string, unknown>,
) {
  // 1. Build and simulate
  const res = await fetch(`${API}/api/${projectId}/instructions/${instruction}/build`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      accounts,
      args,
      feePayer: wallet.publicKey.toBase58(),
      simulate: true,
      encoding: "base64",
    }),
  });
  const built = await res.json();
  if (!res.ok) throw new Error(built.error);
  if (built.simulationError) throw new Error(`Simulation failed: ${JSON.stringify(built.simulationError)}`);

  // 2. Decode (legacy and v0) and sign
  const tx = VersionedTransaction.deserialize(Buffer.from(built.serializedTransaction, "base64"));
  const signed = await wallet.signTransaction(tx);

  // 3. Send and confirm
  const signature = await connection.sendRawTransaction(signed.serialize());
  await connection.confirmTransaction(
    { signature, blockhash: built.recentBlockhash, lastValidBlockHeight: built.lastValidBlockHeight },
    "confirmed",
  );
  return signature;
}
```

With a server key and `@solana/kit` (works for legacy, v0 and v1):

```typescript
import {
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  signTransaction,
} from "@solana/kit";

const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");

export async function signAndSend(serializedTransaction: string, keyPair: CryptoKeyPair) {
  const bytes = getBase64Encoder().encode(serializedTransaction);
  const tx = getTransactionDecoder().decode(bytes);
  const signed = await signTransaction([keyPair], tx); // throws if a required signer is missing
  return rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" })
    .send();
}
```

## Python

`pip install solana solders requests`

```python
import base64
import requests
from solders.keypair import Keypair
from solders.transaction import VersionedTransaction
from solana.rpc.api import Client
from solana.rpc.types import TxOpts

API = "https://api.orquestra.dev"


def build(project_id: str, instruction: str, accounts: dict, args: dict, fee_payer: str) -> dict:
    resp = requests.post(
        f"{API}/api/{project_id}/instructions/{instruction}/build",
        json={"accounts": accounts, "args": args, "feePayer": fee_payer,
              "simulate": True, "encoding": "base64"},
        timeout=30,
    )
    body = resp.json()
    if resp.status_code != 200:
        raise RuntimeError(body.get("error"))
    if body.get("simulationError") is not None:
        raise RuntimeError(f"Simulation failed: {body['simulationError']}")
    return body


def sign_and_send(built: dict, signer: Keypair, rpc_url: str = "https://api.mainnet-beta.solana.com") -> str:
    unsigned = VersionedTransaction.from_bytes(base64.b64decode(built["serializedTransaction"]))
    signed = VersionedTransaction(unsigned.message, [signer])  # signs the message as built
    client = Client(rpc_url)
    sig = client.send_raw_transaction(bytes(signed), opts=TxOpts(preflight_commitment="confirmed")).value
    client.confirm_transaction(sig, "confirmed")
    return str(sig)
```

## Rust

`solana-client`, `solana-sdk`, `bincode`, `base64`, `reqwest` (with `json`), `serde_json`, `anyhow`, `tokio`

```rust
use anyhow::{bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use solana_client::rpc_client::RpcClient;
use solana_sdk::{signature::Keypair, signer::Signer, transaction::VersionedTransaction};

const API: &str = "https://api.orquestra.dev";

async fn build(project_id: &str, ix: &str, accounts: serde_json::Value, args: serde_json::Value, fee_payer: &str) -> Result<serde_json::Value> {
    let body = serde_json::json!({
        "accounts": accounts, "args": args, "feePayer": fee_payer,
        "simulate": true, "encoding": "base64"
    });
    let res: serde_json::Value = reqwest::Client::new()
        .post(format!("{API}/api/{project_id}/instructions/{ix}/build"))
        .json(&body)
        .send()
        .await?
        .json()
        .await?;
    if let Some(err) = res.get("error") { bail!("build failed: {err}") }
    if !res["simulationError"].is_null() { bail!("simulation failed: {}", res["simulationError"]) }
    Ok(res)
}

fn sign_and_send(built: &serde_json::Value, signer: &Keypair, rpc_url: &str) -> Result<String> {
    let bytes = STANDARD.decode(built["serializedTransaction"].as_str().unwrap_or_default())?;
    let unsigned: VersionedTransaction = bincode::deserialize(&bytes)?;
    let signed = VersionedTransaction::try_new(unsigned.message, &[signer])?;
    let sig = RpcClient::new(rpc_url.to_string()).send_and_confirm_transaction(&signed)?;
    Ok(sig.to_string())
}
```

## More than one signer

If an instruction needs several signers (for example a new account keypair besides the fee payer), every one of them must sign the same bytes. Pass all keypairs to the signing call above, or partially sign in one place and add the remaining signatures elsewhere before sending. A transaction missing a signature is rejected by the RPC.

For multisig wallets, do not sign directly: turn the instruction into a Squads proposal. See [Squads Proposals](/docs/squads).

## Before you sign

- Check `provenance.origin`. `manual` means the IDL was uploaded by someone and is not verified on chain.
- Read `riskLevel` / `riskReasons` from a simulated build, or run [explain](/docs/api/simulate) on transactions you did not build.
- Never put private keys in code or in prompts. Load them from a keystore or environment, or use a signer service such as [`@orquestradev/signer-mcp`](/docs/packages).
