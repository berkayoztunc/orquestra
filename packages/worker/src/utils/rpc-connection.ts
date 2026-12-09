import { Connection, type Commitment } from '@solana/web3.js'
import { guardedRpcFetch } from './rpc-guard'

/**
 * `@solana/web3.js` Connection wired to the RPC quota guard. Use instead of
 * `new Connection(url)`: by default web3.js retries a 429 up to five times
 * with backoff, which spends more of a drained quota and holds the request
 * open for seconds. Here a 429 (or an endpoint still cooling down) throws
 * `RpcRateLimitedError` at once.
 */
export function createRpcConnection(rpcUrl: string, commitment?: Commitment): Connection {
  return new Connection(rpcUrl, {
    commitment,
    fetch: guardedRpcFetch,
    disableRetryOnRateLimit: true,
  })
}
