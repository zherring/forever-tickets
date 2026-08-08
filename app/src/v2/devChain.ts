import { defineChain, type Address } from 'viem'

// Local Anvil fork started by sim/dev.sh (see DELIVERABLE 1). Same chain id as real Base — Anvil
// forks inherit the forked chain's id unless overridden — just pointed at the local RPC port.
export const DEV_RPC_URL = 'http://127.0.0.1:8546'

export const devChain = /* #__PURE__ */ defineChain({
  id: 8453,
  name: 'anvil-base-fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [DEV_RPC_URL] } },
})

type JsonRpcId = number

async function rpc<T = unknown>(method: string, params: unknown[] = [], url: string = DEV_RPC_URL): Promise<T> {
  const id: JsonRpcId = Date.now()
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`)
  const json = await res.json() as { result?: T, error?: { message?: string, code?: number } }
  if (json.error) throw new Error(`${method} failed: ${json.error.message ?? JSON.stringify(json.error)}`)
  return json.result as T
}

const toHex = (value: bigint) => `0x${value.toString(16)}` as const

/// anvil_setBalance — sets an address's ETH balance outright (not additive).
export async function setBalance(address: Address, wei: bigint, url: string = DEV_RPC_URL): Promise<void> {
  await rpc('anvil_setBalance', [address, toHex(wei)], url)
}

/// evm_increaseTime + evm_mine — advances the fork's clock and mines a block so the new
/// timestamp is actually observable by contracts (increaseTime alone only affects the *next*
/// block's timestamp).
export async function increaseTime(seconds: number, url: string = DEV_RPC_URL): Promise<void> {
  await rpc('evm_increaseTime', [Math.floor(seconds)], url)
  await rpc('evm_mine', [], url)
}

/// anvil_mine — mines `count` empty blocks (used to get past a draw's revealBlock).
export async function mine(count: number | bigint, url: string = DEV_RPC_URL): Promise<void> {
  const n = typeof count === 'bigint' ? count : BigInt(Math.floor(count))
  if (n <= 0n) return
  await rpc('anvil_mine', [toHex(n)], url)
}

/// anvil_impersonateAccount — lets a walletClient built with `account: <address>` (no private
/// key) send transactions as that address; Anvil signs on its behalf. Used for the vault- and
/// Brush-owner-only calls the dev toolbar needs (see YieldCollectorModuleV2.depositTestYieldETH
/// and BasePaint.paint()).
export async function impersonate(address: Address, url: string = DEV_RPC_URL): Promise<void> {
  await rpc('anvil_impersonateAccount', [address], url)
}

export async function stopImpersonating(address: Address, url: string = DEV_RPC_URL): Promise<void> {
  await rpc('anvil_stopImpersonatingAccount', [address], url)
}

/// evm_setNextBlockTimestamp — pins the timestamp of the next mined block exactly, useful when a
/// caller needs a precise boundary rather than "at least N seconds from now".
export async function setNextBlockTimestamp(timestamp: number | bigint, url: string = DEV_RPC_URL): Promise<void> {
  const ts = typeof timestamp === 'bigint' ? timestamp : BigInt(Math.floor(timestamp))
  await rpc('evm_setNextBlockTimestamp', [toHex(ts)], url)
}

/// Shape written by sim/dev.mjs to app/public/dev-deployment.json. `ticketPrice` is serialized as
/// a decimal string (JSON has no bigint) — callers should wrap it in BigInt(...).
export interface DevDeployment {
  chainId: number
  rpcUrl: string
  pool: Address
  module: Address
  vault: Address
  basePaint: Address
  basePaintRewards: Address
  weth: Address
  aWeth: Address
  aavePool: Address
  ticketPrice: string
  seededDays: number[]
  blockNumber: number
}

/// Fetches /dev-deployment.json (served from app/public/ by Vite). Returns null if it's missing
/// or unparseable — the normal case when running the app against real Base instead of the local
/// dev fork, so callers should treat null as "dev harness not active", not as an error.
export async function loadDevDeployment(): Promise<DevDeployment | null> {
  try {
    const res = await fetch('/dev-deployment.json', { cache: 'no-store' })
    if (!res.ok) return null
    return await res.json() as DevDeployment
  } catch {
    return null
  }
}
