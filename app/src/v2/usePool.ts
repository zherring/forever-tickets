import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPublicClient, http, parseEther, type Address, type PublicClient } from 'viem'
import { moduleV2Abi as baseModuleAbi, poolAbi as basePoolAbi } from '../contractsV2'
import { DEV_RPC_URL, devChain, loadDevDeployment, type DevDeployment, impersonate, increaseTime, mine, setBalance } from './devChain'
import { useBurner } from './useBurner'

// ---------------------------------------------------------------------------
// ABI extensions — contractsV2.ts's poolAbi/moduleV2Abi were trimmed for AppV2's needs; usePool
// needs a few more views (full pendingDraw incl. reArms, per-ticket detail, totalTicketPrincipal)
// plus the vault-only depositTestYieldETH the dev toolbar drives via impersonation.
// ---------------------------------------------------------------------------
const poolExtraAbi = [
  { type: 'function', name: 'ELIGIBILITY_DELAY', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'PICK_WINDOW', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  // MAX_DRAW_REARMS / MAX_DRAW_EDITIONS: verified constants in src/ForeverTicketPool.sol
  // (`uint16 public constant MAX_DRAW_REARMS = 3;`, `uint256 public constant MAX_DRAW_EDITIONS = 10;`).
  { type: 'function', name: 'MAX_DRAW_REARMS', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  { type: 'function', name: 'MAX_DRAW_EDITIONS', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'totalTicketPrincipal', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'liveTicketIds', stateMutability: 'view',
    inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function', name: 'tickets', stateMutability: 'view',
    inputs: [{ type: 'uint256' }],
    outputs: [
      { name: 'owner', type: 'address' }, { name: 'purchaseTime', type: 'uint64' }, { name: 'principal', type: 'uint128' },
    ],
  },
  {
    type: 'function', name: 'pendingDraw', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'createdAt', type: 'uint64' }, { name: 'revealBlock', type: 'uint64' },
      { name: 'editions', type: 'uint32' }, { name: 'reArms', type: 'uint16' },
    ],
  },
] as const
const poolAbi = [...basePoolAbi, ...poolExtraAbi] as const

const moduleExtraAbi = [
  { type: 'function', name: 'depositTestYieldETH', stateMutability: 'payable', inputs: [], outputs: [{ type: 'uint256' }] },
] as const
const moduleAbi = [...baseModuleAbi, ...moduleExtraAbi] as const

const basePaintAbi = [
  { type: 'function', name: 'today', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'openEditionPrice', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'paint', stateMutability: 'nonpayable',
    inputs: [{ name: 'day', type: 'uint256' }, { name: 'tokenId', type: 'uint256' }, { name: 'pixels', type: 'bytes' }],
    outputs: [],
  },
] as const

const aWethBalanceOfAbi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const

// Real mainnet BasePaint Brush holder (see sim/dev.mjs's advanceOneDay() for the full "Empty
// canvas" reasoning this works around) — reused here so the dev toolbar's "advance day" /
// "collect now" buttons can paint a synthetic day exactly like the seeding script does.
const BRUSH_TOKEN_ID = 1n
const BRUSH_OWNER = '0x1E79b045Dc29eAe9fdc69673c9DCd7C53E5E159D' as Address

// Resolved from the real BasePaint contract's ERC1155 uri(): `uri(1) -> "https://basepaint.xyz/api/art/{id}"`,
// and that metadata JSON's `image` field points at this endpoint (verified against a real day:
// `curl https://basepaint.xyz/api/art/500` -> image: "https://basepaint.xyz/api/art/image?day=500",
// content-type image/png). Using the image endpoint directly (skipping the metadata JSON hop)
// since day -> image is all the vault list needs.
const IMAGE_BASE_URL = 'https://basepaint.xyz/api/art/image?day='

const POLL_MS = 4000
const DEFAULT_TEST_YIELD_ETH = '0.05'
// eth_estimateGas is taken against the current block; by the time a tx actually lands, Aave's
// per-block interest-index accrual can nudge the real execution path (extra cold SSTOREs) just
// enough to run out of gas inside Aave's reentrancy sentry. A generous fixed gas limit sidesteps
// that estimation/execution skew instead of chasing it per call site — same reasoning and same
// value as sim/simulate.mjs's and sim/dev.mjs's DEFAULT_GAS, verified against this pool's real
// Aave-touching calls (withdraw/rageQuit/collectBasePaints) reverting out of gas without it.
const DEFAULT_GAS = 4_000_000n

/// Waits for a transaction and THROWS if it reverted. `waitForTransactionReceipt` resolves for
/// reverted transactions too, and because every write here passes an explicit `gas` (to dodge
/// Aave's estimation skew) viem also skips the simulation that would otherwise surface the
/// revert up front. Without this check a failed action resolves exactly like a successful one,
/// so the UI reports success for a transaction that did nothing.
async function waitForSuccess(
  client: { waitForTransactionReceipt: (args: { hash: `0x${string}` }) => Promise<{ status: string }> },
  hash: `0x${string}`,
  label: string,
): Promise<void> {
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`${label} reverted on-chain (${hash})`)
}

const toBig = (value: unknown): bigint => {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' || typeof value === 'string') return BigInt(value)
  return 0n
}

// ---------------------------------------------------------------------------
// Public types — the exact shape other agents build UI against.
// ---------------------------------------------------------------------------
export interface PoolConfig {
  pool: Address
  module: Address
  ticketPrice: bigint
  maxTickets: bigint
  experimentEnded: boolean
  endedAt: bigint
  /// ForeverTicketPool.ELIGIBILITY_DELAY — a ticket must be this old (relative to a draw's
  /// createdAt) to be eligible for that draw. True on-chain constant; read once per pool address,
  /// not every poll (see poolConstantsRef in usePool).
  eligibilityDelay: bigint
  /// ForeverTicketPool.PICK_WINDOW — how long a won pick stays claimable before expiring.
  pickWindow: bigint
  /// ForeverTicketPool.MAX_DRAW_REARMS — resolveDraw() gives up (DrawSkipped) instead of
  /// re-arming past this many times when the reveal blockhash is stale/zero.
  maxDrawReArms: number
  /// ForeverTicketPool.MAX_DRAW_EDITIONS — the largest single draw prepareDrawDeposit() will
  /// accept; bounds resolveDraw()'s per-edition pick-minting loop.
  maxDrawEditions: number
}

export interface PoolStats {
  liveTicketCount: bigint
  /// Tickets that actually satisfy the draw's eligibility cutoff — the honest denominator for
  /// any odds display. No contract view exposes it (`activatedCount` only advances inside
  /// resolveDraw), so it is enumerated client-side using the same rule resolveDraw applies.
  eligibleTicketCount: bigint
  totalTicketPrincipal: bigint
  poolAWeth: bigint
  escrowYield: bigint
  availableYield: bigint
  isSolvent: boolean
  principalFloor: bigint
  /// The following three are read straight off YieldCollectorModuleV2.quoteCollection()'s tuple
  /// (mintCost/editionsRemaining/amountRemaining) — feeds a "progress toward the next canvas"
  /// meter. mintCost is the WETH cost of the next collectable batch (0 if nothing is affordable
  /// right now); editionsRemaining/amountRemaining are what's left of the module's rolling
  /// 24h spend caps.
  mintCost: bigint
  editionsRemaining: bigint
  amountRemaining: bigint
  /// ForeverTicketPool.livePickCount — outstanding unspent picks across all holders.
  livePickCount: bigint
  /// ForeverTicketPool.totalInventory — total banked BasePaint editions sitting in the vault.
  totalInventory: bigint
}

export interface MyTicket {
  id: bigint
  purchaseTime: bigint
  principal: bigint
  eligible: boolean
}

export interface MyPick {
  id: bigint
  expiresAt: bigint
  spent: boolean
  expired: boolean
}

export interface Me {
  tickets: MyTicket[]
  picks: MyPick[]
  claimablePrincipal: bigint
}

export interface VaultEntry {
  day: number
  amount: number
  imageUrl: string
}

export interface DrawState {
  pending: boolean
  editions: number
  createdAt: bigint
  revealBlock: bigint
  reArms: number
  ready: boolean
  expired: boolean
  hasEligible: boolean
  /// The BasePaint day whose mint created this draw. Not stored on the pendingDraw() view itself
  /// (PendingDraw only has createdAt/revealBlock/editions/reArms) — derived from the most recent
  /// PendingDrawCreated event still inside the bounded history scan window (see `history` below).
  /// null if that event has aged out of the window or hasn't been observed yet.
  triggeringDay: bigint | null
}

/// How a single draw-lifecycle receipt ended, as observed on-chain:
/// - 'resolved': DrawResolved fired — editions were assigned to winning tickets.
/// - 'skipped': DrawSkipped fired — either no ticket was eligible, or MAX_DRAW_REARMS was hit.
/// - 'rearmed': DrawReArmed fired — the reveal blockhash was stale/zero and resolveDraw() rescheduled.
///   A single draw can produce several 'rearmed' receipts before its final resolved/skipped one.
export type DrawOutcome = 'resolved' | 'skipped' | 'rearmed'

export interface DrawRecord {
  outcome: DrawOutcome
  /// The BasePaint day that created this draw (from the correlated PendingDrawCreated event).
  /// null if that event fell outside the bounded scan window (see HISTORY_LOOKBACK_BLOCKS).
  triggeringDay: bigint | null
  /// Editions at stake in this draw (inherited from PendingDrawCreated; DrawSkipped/DrawResolved
  /// also carry their own `editions`, which is used directly for those two outcomes).
  editions: number
  /// The reveal block in effect for this receipt: the block a 'rearmed' receipt just moved reveal
  /// to, or the block that was current at 'resolved'/'skipped' time.
  revealBlock: bigint
  /// DrawResolved's `eligibleTickets` (the activated-ticket count the winner was drawn from).
  /// Only emitted on resolution — null for 'skipped'/'rearmed' receipts.
  eligibleTicketCount: bigint | null
  /// DrawResolved's `seedHash` — the consumed reveal blockhash. Only emitted on resolution.
  seedHash: `0x${string}` | null
  /// Winning ticket owners for this draw, read from PickWon events sharing the DrawResolved
  /// event's transaction hash. Always empty for 'skipped'/'rearmed'.
  winners: Address[]
  blockNumber: bigint
  timestamp: bigint
}

export interface PoolActions {
  buyTickets: (count: number) => Promise<void>
  rageQuit: (ids: number[]) => Promise<void>
  withdraw: () => Promise<void>
  claimCanvas: (pickId: number, day: number) => Promise<void>
  resolveDraw: () => Promise<void>
}

export interface DevActions {
  advanceDay: () => Promise<void>
  collectNow: () => Promise<void>
  resolveNow: () => Promise<void>
  fastForwardPickWindow: () => Promise<void>
  fundMe: () => Promise<void>
}

export interface UsePoolResult {
  loading: boolean
  error: string | null
  /// The most recently polled block's timestamp — what the contract actually judges eligibility
  /// and pick expiry against. Countdown/eligibility UI should compute against this, not
  /// Date.now(): on the dev fork (and generally, if the browser clock skews from the chain) the
  /// two can differ by a lot. See usePool's `refresh()` for how this is kept fresh.
  now: bigint
  config: PoolConfig
  stats: PoolStats
  me: Me
  vault: VaultEntry[]
  /// 'ok' once `vault` reflects a real (possibly empty) read; 'error' if the last vault scan
  /// threw, in which case `vault` still holds whatever was last successfully loaded — never
  /// silently fabricated as "empty". Check this before treating an empty `vault` as "nothing
  /// banked yet".
  vaultStatus: 'ok' | 'error'
  draw: DrawState | null
  /// Reconstructed draw-lifecycle receipts, newest first, from a bounded recent block-range scan
  /// (see HISTORY_LOOKBACK_BLOCKS in usePool.ts for the window and reasoning).
  history: DrawRecord[]
  /// Same ok/error contract as vaultStatus: 'error' means the last history scan failed and
  /// `history` still holds the last successfully-scanned data, not a fabricated empty list.
  historyStatus: 'ok' | 'error'
  actions: PoolActions
  dev: DevActions
  refresh: () => void
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address

const emptyConfig: PoolConfig = {
  pool: ZERO_ADDRESS, module: ZERO_ADDRESS, ticketPrice: 0n, maxTickets: 0n, experimentEnded: false, endedAt: 0n,
  eligibilityDelay: 0n, pickWindow: 0n, maxDrawReArms: 0, maxDrawEditions: 0,
}
const emptyStats: PoolStats = {
  liveTicketCount: 0n, eligibleTicketCount: 0n, totalTicketPrincipal: 0n, poolAWeth: 0n, escrowYield: 0n, availableYield: 0n, isSolvent: true, principalFloor: 0n,
  mintCost: 0n, editionsRemaining: 0n, amountRemaining: 0n, livePickCount: 0n, totalInventory: 0n,
}
const emptyMe: Me = { tickets: [], picks: [], claimablePrincipal: 0n }

// Base's block time is ~2s. 302,400 blocks is roughly a week — generous enough for a "recent draw
// history" panel (draws normally resolve within REVEAL_DELAY=10 blocks of being created) without
// scanning from the pool's genesis on every mount. Clamped against the pool's own deployment block
// (scanFromBlock) as a floor, same as the vault scan.
const HISTORY_LOOKBACK_BLOCKS = 302_400n

interface CollectionQuote {
  day: bigint
  amountIn: bigint
  mintCost: bigint
  editions: bigint
  availableYield: bigint
  amountRemaining: bigint
  editionsRemaining: bigint
}

/// Counts the live tickets that satisfy a draw's eligibility cutoff, applying exactly the rule
/// `resolveDraw` uses (`purchaseTime + ELIGIBILITY_DELAY <= cutoff`). Batched through multicall
/// where available, with a plain-parallel fallback so a chain without multicall3 still works.
async function readEligibleTicketCount(
  client: PublicClient,
  pool: Address,
  liveCount: bigint,
  eligibilityDelay: bigint,
  cutoff: bigint,
): Promise<bigint> {
  const n = Number(liveCount)
  if (n === 0) return 0n

  const idCall = (i: number) => ({
    address: pool, abi: poolAbi, functionName: 'liveTicketIds', args: [BigInt(i)],
  })
  const ticketCall = (id: bigint) => ({
    address: pool, abi: poolAbi, functionName: 'tickets', args: [id],
  })

  let ids: bigint[]
  let rows: readonly (readonly [Address, number | bigint, number | bigint])[]
  try {
    const idCalls = Array.from({ length: n }, (_, i) => idCall(i))
    ids = (await client.multicall({ contracts: idCalls as never, allowFailure: false })) as unknown as bigint[]
    const ticketCalls = ids.map(ticketCall)
    rows = (await client.multicall({ contracts: ticketCalls as never, allowFailure: false })) as unknown as
      readonly (readonly [Address, number | bigint, number | bigint])[]
  } catch {
    ids = await Promise.all(
      Array.from({ length: n }, (_, i) => client.readContract(idCall(i) as never) as Promise<bigint>),
    )
    rows = await Promise.all(
      ids.map((id) => client.readContract(ticketCall(id) as never) as Promise<readonly [Address, number | bigint, number | bigint]>),
    )
  }

  let eligible = 0n
  for (const row of rows) {
    if (toBig(row[1]) + eligibilityDelay <= cutoff) eligible += 1n
  }
  return eligible
}

function normalizeQuote(value: unknown): CollectionQuote {
  const q = (value ?? {}) as Partial<Record<keyof CollectionQuote, unknown>>
  return {
    day: toBig(q.day), amountIn: toBig(q.amountIn), mintCost: toBig(q.mintCost),
    editions: toBig(q.editions), availableYield: toBig(q.availableYield),
    amountRemaining: toBig(q.amountRemaining), editionsRemaining: toBig(q.editionsRemaining),
  }
}

// ---------------------------------------------------------------------------
// Draw history reconstruction — internal event shapes + the pure correlator that turns raw
// PendingDrawCreated/DrawReArmed/DrawSkipped/DrawResolved/PickWon logs into DrawRecord[].
// ---------------------------------------------------------------------------
interface CreatedLog { day: bigint, editions: number, revealBlock: bigint, blockNumber: bigint, logIndex: number }
interface ReArmedLog { newRevealBlock: bigint, blockNumber: bigint, logIndex: number }
interface SkippedLog { editions: number, blockNumber: bigint, logIndex: number }
interface ResolvedLog {
  editions: number, eligibleTickets: bigint, seedHash: `0x${string}`,
  blockNumber: bigint, logIndex: number, transactionHash: `0x${string}`,
}
interface PickWonLog { owner: Address, transactionHash: `0x${string}` }

interface HistoryCache {
  pool: Address | null
  lastScannedBlock: bigint | null // inclusive high-water mark; null = never scanned for this pool
  created: CreatedLog[]
  rearmed: ReArmedLog[]
  skipped: SkippedLog[]
  resolved: ResolvedLog[]
  pickWon: PickWonLog[]
  blockTimestamps: Map<string, bigint>
}

function freshHistoryCache(pool: Address | null): HistoryCache {
  return { pool, lastScannedBlock: null, created: [], rearmed: [], skipped: [], resolved: [], pickWon: [], blockTimestamps: new Map() }
}

/// Pure in-memory correlator: walks every draw-lifecycle log in chronological order, folding each
/// DrawReArmed/DrawSkipped/DrawResolved into a DrawRecord "receipt" attributed back to whichever
/// PendingDrawCreated most recently opened that draw (the pool only ever has one PendingDraw
/// outstanding at a time, so this pairing is unambiguous as long as the originating
/// PendingDrawCreated is still inside the scanned window — see triggeringDay's null case
/// otherwise). Returns records newest-first, plus the still-open draw's triggeringDay if the walk
/// ends without a terminal (resolved/skipped) event for it.
function buildDrawHistory(cache: HistoryCache): { records: DrawRecord[], openTriggeringDay: bigint | null } {
  type Tagged =
    | ({ kind: 'created' } & CreatedLog)
    | ({ kind: 'rearmed' } & ReArmedLog)
    | ({ kind: 'skipped' } & SkippedLog)
    | ({ kind: 'resolved' } & ResolvedLog)

  const all: Tagged[] = [
    ...cache.created.map((e) => ({ kind: 'created' as const, ...e })),
    ...cache.rearmed.map((e) => ({ kind: 'rearmed' as const, ...e })),
    ...cache.skipped.map((e) => ({ kind: 'skipped' as const, ...e })),
    ...cache.resolved.map((e) => ({ kind: 'resolved' as const, ...e })),
  ]
  all.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : (a.blockNumber < b.blockNumber ? -1 : 1)))

  const winnersByTx = new Map<string, Address[]>()
  for (const p of cache.pickWon) {
    const arr = winnersByTx.get(p.transactionHash)
    if (arr) arr.push(p.owner)
    else winnersByTx.set(p.transactionHash, [p.owner])
  }

  const records: DrawRecord[] = []
  let current: { day: bigint, editions: number, revealBlock: bigint } | null = null

  for (const ev of all) {
    const timestamp = cache.blockTimestamps.get(ev.blockNumber.toString()) ?? 0n
    if (ev.kind === 'created') {
      current = { day: ev.day, editions: ev.editions, revealBlock: ev.revealBlock }
    } else if (ev.kind === 'rearmed') {
      records.push({
        outcome: 'rearmed', triggeringDay: current?.day ?? null, editions: current?.editions ?? 0,
        revealBlock: ev.newRevealBlock, eligibleTicketCount: null, seedHash: null, winners: [],
        blockNumber: ev.blockNumber, timestamp,
      })
      if (current) current.revealBlock = ev.newRevealBlock
    } else if (ev.kind === 'skipped') {
      records.push({
        outcome: 'skipped', triggeringDay: current?.day ?? null, editions: ev.editions,
        revealBlock: current?.revealBlock ?? 0n, eligibleTicketCount: null, seedHash: null, winners: [],
        blockNumber: ev.blockNumber, timestamp,
      })
      current = null
    } else {
      records.push({
        outcome: 'resolved', triggeringDay: current?.day ?? null, editions: ev.editions,
        revealBlock: current?.revealBlock ?? 0n, eligibleTicketCount: ev.eligibleTickets, seedHash: ev.seedHash,
        winners: winnersByTx.get(ev.transactionHash) ?? [],
        blockNumber: ev.blockNumber, timestamp,
      })
      current = null
    }
  }

  records.reverse()
  return { records, openTriggeringDay: current?.day ?? null }
}

/// Shared v2 lottery-pool data layer: polls the local Anvil dev fork (see sim/dev.mjs /
/// app/public/dev-deployment.json) via the embedded burner wallet, and exposes read state +
/// write actions in one hook. Every write here goes through the burner's local-key walletClient,
/// so there is no confirmation popup — see useBurner.ts.
export function usePool(): UsePoolResult {
  const burner = useBurner()
  const [deployment, setDeployment] = useState<DevDeployment | null>(null)
  const [deploymentLoaded, setDeploymentLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState<bigint>(0n)
  const [config, setConfig] = useState<PoolConfig>(emptyConfig)
  const [stats, setStats] = useState<PoolStats>(emptyStats)
  const [me, setMe] = useState<Me>(emptyMe)
  const [vault, setVault] = useState<VaultEntry[]>([])
  const [vaultStatus, setVaultStatus] = useState<'ok' | 'error'>('ok')
  const [draw, setDraw] = useState<DrawState | null>(null)
  const [history, setHistory] = useState<DrawRecord[]>([])
  const [historyStatus, setHistoryStatus] = useState<'ok' | 'error'>('ok')
  const [refreshNonce, setRefreshNonce] = useState(0)

  // True on-chain constants (ELIGIBILITY_DELAY/PICK_WINDOW/MAX_DRAW_REARMS/MAX_DRAW_EDITIONS)
  // don't change for a given pool address, so they're read once per pool (cached here) instead of
  // every 4s poll tick — see the cache-population step at the top of refresh().
  const poolConstantsRef = useRef<{ pool: Address | null, values: { eligibilityDelay: bigint, pickWindow: bigint, maxDrawReArms: number, maxDrawEditions: number } | null }>({ pool: null, values: null })

  // Incremental draw-history scan state: raw logs + a high-water mark so repeat polls only fetch
  // blocks newer than the last scan, and a block-timestamp cache so repeat correlation passes
  // don't re-fetch blocks they've already resolved a timestamp for.
  const historyCacheRef = useRef<HistoryCache>(freshHistoryCache(null))

  useEffect(() => {
    let cancelled = false
    void loadDevDeployment().then((found) => {
      if (cancelled) return
      setDeployment(found)
      setDeploymentLoaded(true)
      if (!found) {
        setLoading(false)
        setError('app/public/dev-deployment.json not found — run `bash sim/dev.sh` first.')
      }
    })
    return () => { cancelled = true }
  }, [])

  const rpcUrl = deployment?.rpcUrl || DEV_RPC_URL

  const publicClient = useMemo<PublicClient | null>(() => {
    if (!deployment) return null
    return createPublicClient({ chain: devChain, transport: http(rpcUrl) })
  }, [deployment, rpcUrl])

  const scanFromBlock = useMemo(() => deployment ? BigInt(deployment.blockNumber) : 0n, [deployment])

  // Vault list: banked/donated/claimed days discovered by scanning the pool's ERC1155 lifecycle
  // events (cribbed from AppV2.tsx's loadInventoryByDay), unioned with sim/dev.mjs's known seed
  // days, then confirmed against a live inventory(day) read so claimed-out days drop off.
  //
  // Returns a discriminated result rather than swallowing failures into `[]`: an RPC error and a
  // genuinely empty vault must stay distinguishable to callers (a UI that can't tell them apart
  // would wrongly tell a holder "nothing banked yet" while their pick quietly expires).
  const refreshVault = useCallback(async (
    client: PublicClient, poolAddr: Address, seededDays: number[],
  ): Promise<{ status: 'ok', entries: VaultEntry[] } | { status: 'error', error: string }> => {
    try {
      const latest = await client.getBlockNumber()
      const fromBlock = scanFromBlock < latest ? scanFromBlock : 0n
      const [banked, donated, claimed] = await Promise.all([
        client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'ArtBanked', fromBlock, toBlock: latest }),
        client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'ArtDonated', fromBlock, toBlock: latest }),
        client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'CanvasClaimed', fromBlock, toBlock: latest }),
      ])
      const days = new Set<number>(seededDays)
      for (const log of banked) if (typeof log.args.day === 'bigint') days.add(Number(log.args.day))
      for (const log of donated) if (typeof log.args.day === 'bigint') days.add(Number(log.args.day))
      for (const log of claimed) if (typeof log.args.day === 'bigint') days.add(Number(log.args.day))

      const dayList = [...days]
      const amounts = await Promise.all(dayList.map((day) =>
        client.readContract({ address: poolAddr, abi: poolAbi, functionName: 'inventory', args: [BigInt(day)] }) as Promise<bigint>,
      ))
      const entries = dayList
        .map((day, i) => ({ day, amount: Number(amounts[i] ?? 0n), imageUrl: `${IMAGE_BASE_URL}${day}` }))
        .filter((entry) => entry.amount > 0)
        .sort((a, b) => a.day - b.day)
      return { status: 'ok', entries }
    } catch (reason) {
      return { status: 'error', error: reason instanceof Error ? reason.message : 'Failed to load vault' }
    }
  }, [scanFromBlock])

  // Draw history: incrementally scans PendingDrawCreated/DrawReArmed/DrawSkipped/DrawResolved/
  // PickWon logs over a bounded, moving window (HISTORY_LOOKBACK_BLOCKS), only fetching blocks
  // past the previous scan's high-water mark, then re-correlates the cached raw logs in memory
  // (buildDrawHistory is pure and cheap — no RPC calls). Same ok/error discriminated result as
  // refreshVault, for the same reason: a scan failure must not read as "no draws ever happened".
  const refreshHistory = useCallback(async (
    client: PublicClient, poolAddr: Address, latest: bigint,
  ): Promise<{ status: 'ok', records: DrawRecord[], openTriggeringDay: bigint | null } | { status: 'error', error: string }> => {
    try {
      if (historyCacheRef.current.pool !== poolAddr) {
        historyCacheRef.current = freshHistoryCache(poolAddr)
      }
      const cache = historyCacheRef.current

      const windowFloorRaw = latest > HISTORY_LOOKBACK_BLOCKS ? latest - HISTORY_LOOKBACK_BLOCKS : 0n
      const windowFloor = scanFromBlock > windowFloorRaw ? scanFromBlock : windowFloorRaw

      const fromBlock = cache.lastScannedBlock === null ? windowFloor : cache.lastScannedBlock + 1n
      if (fromBlock <= latest) {
        const [createdLogs, rearmedLogs, skippedLogs, resolvedLogs, pickWonLogs] = await Promise.all([
          client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'PendingDrawCreated', fromBlock, toBlock: latest }),
          client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'DrawReArmed', fromBlock, toBlock: latest }),
          client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'DrawSkipped', fromBlock, toBlock: latest }),
          client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'DrawResolved', fromBlock, toBlock: latest }),
          client.getContractEvents({ address: poolAddr, abi: poolAbi, eventName: 'PickWon', fromBlock, toBlock: latest }),
        ])

        for (const log of createdLogs) {
          if (typeof log.args.day === 'bigint' && typeof log.args.editions === 'bigint' && typeof log.args.revealBlock === 'bigint') {
            cache.created.push({
              day: log.args.day, editions: Number(log.args.editions), revealBlock: log.args.revealBlock,
              blockNumber: log.blockNumber, logIndex: log.logIndex,
            })
          }
        }
        for (const log of rearmedLogs) {
          if (typeof log.args.newRevealBlock === 'bigint') {
            cache.rearmed.push({ newRevealBlock: log.args.newRevealBlock, blockNumber: log.blockNumber, logIndex: log.logIndex })
          }
        }
        for (const log of skippedLogs) {
          if (typeof log.args.editions === 'bigint') {
            cache.skipped.push({ editions: Number(log.args.editions), blockNumber: log.blockNumber, logIndex: log.logIndex })
          }
        }
        for (const log of resolvedLogs) {
          if (typeof log.args.editions === 'bigint' && typeof log.args.eligibleTickets === 'bigint' && log.args.seedHash) {
            cache.resolved.push({
              editions: Number(log.args.editions), eligibleTickets: log.args.eligibleTickets, seedHash: log.args.seedHash,
              blockNumber: log.blockNumber, logIndex: log.logIndex, transactionHash: log.transactionHash,
            })
          }
        }
        for (const log of pickWonLogs) {
          if (log.args.owner) cache.pickWon.push({ owner: log.args.owner, transactionHash: log.transactionHash })
        }
        cache.lastScannedBlock = latest
      }

      // Prune anything that's aged out of the moving window so the cache and its memory footprint
      // stay bounded, matching HISTORY_LOOKBACK_BLOCKS rather than growing without limit.
      cache.created = cache.created.filter((e) => e.blockNumber >= windowFloor)
      cache.rearmed = cache.rearmed.filter((e) => e.blockNumber >= windowFloor)
      cache.skipped = cache.skipped.filter((e) => e.blockNumber >= windowFloor)
      cache.resolved = cache.resolved.filter((e) => e.blockNumber >= windowFloor)
      const resolvedTxHashes = new Set(cache.resolved.map((e) => e.transactionHash))
      cache.pickWon = cache.pickWon.filter((e) => resolvedTxHashes.has(e.transactionHash))
      for (const key of cache.blockTimestamps.keys()) {
        if (BigInt(key) < windowFloor) cache.blockTimestamps.delete(key)
      }

      const neededBlocks = new Set<string>()
      for (const e of cache.rearmed) neededBlocks.add(e.blockNumber.toString())
      for (const e of cache.skipped) neededBlocks.add(e.blockNumber.toString())
      for (const e of cache.resolved) neededBlocks.add(e.blockNumber.toString())
      const missing = [...neededBlocks].filter((k) => !cache.blockTimestamps.has(k))
      if (missing.length > 0) {
        const fetched = await Promise.all(missing.map((k) => client.getBlock({ blockNumber: BigInt(k) })))
        fetched.forEach((b, i) => cache.blockTimestamps.set(missing[i], b.timestamp))
      }

      const { records, openTriggeringDay } = buildDrawHistory(cache)
      return { status: 'ok', records, openTriggeringDay }
    } catch (reason) {
      return { status: 'error', error: reason instanceof Error ? reason.message : 'Failed to load draw history' }
    }
  }, [scanFromBlock])

  const refresh = useCallback(async () => {
    if (!deployment || !publicClient) return
    setLoading(true)
    try {
      const poolAddr = deployment.pool
      const moduleAddr = deployment.module
      const account = burner.address

      // Constants: cached per pool address (see poolConstantsRef's declaration) rather than
      // re-read every poll tick — populated once here on a cache miss.
      if (poolConstantsRef.current.pool !== poolAddr) {
        const [eligibilityDelay, pickWindow, maxDrawReArms, maxDrawEditions] = await Promise.all([
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ELIGIBILITY_DELAY' }) as Promise<bigint>,
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'PICK_WINDOW' }) as Promise<bigint>,
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'MAX_DRAW_REARMS' }) as Promise<number>,
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'MAX_DRAW_EDITIONS' }) as Promise<bigint>,
        ])
        poolConstantsRef.current = {
          pool: poolAddr,
          values: { eligibilityDelay, pickWindow, maxDrawReArms: Number(maxDrawReArms), maxDrawEditions: Number(maxDrawEditions) },
        }
      }
      const poolConstants = poolConstantsRef.current.values
      if (!poolConstants) throw new Error('pool constants failed to load')
      const { eligibilityDelay, pickWindow, maxDrawReArms, maxDrawEditions } = poolConstants

      const [
        ticketPrice, maxTickets, experimentEnded, endedAt,
        liveTicketCount, totalTicketPrincipal, poolAWeth, escrowYield, isSolvent,
        principalFloor, livePickCount, totalInventory, quoteRaw,
        statusRaw, pendingDrawRaw,
      ] = await Promise.all([
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticketPrice' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'maxTickets' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'experimentEnded' }) as Promise<boolean>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'endedAt' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'liveTicketCount' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'totalTicketPrincipal' }) as Promise<bigint>,
        publicClient.readContract({ address: deployment.aWeth, abi: aWethBalanceOfAbi, functionName: 'balanceOf', args: [poolAddr] }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'availableEscrowYield' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'isSolvent' }) as Promise<boolean>,
        publicClient.readContract({ address: moduleAddr, abi: moduleAbi, functionName: 'principalFloor' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'livePickCount' }) as Promise<bigint>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'totalInventory' }) as Promise<bigint>,
        // quoteCollection() carries availableYield alongside mintCost/editionsRemaining/
        // amountRemaining — one call now covers what used to be a separate module.availableYield()
        // read plus the three new PoolStats fields.
        publicClient.readContract({ address: moduleAddr, abi: moduleAbi, functionName: 'quoteCollection' }),
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'resolveStatus' }) as Promise<readonly [boolean, boolean, boolean, boolean]>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'pendingDraw' }) as Promise<readonly [bigint, bigint, number, number]>,
      ])

      const quote = normalizeQuote(quoteRaw)

      const [pending, ready, expired, hasEligible] = statusRaw
      const [createdAtRaw, revealBlockRaw, editionsRaw, reArmsRaw] = pendingDrawRaw
      const createdAt = toBig(createdAtRaw)
      const nextDrawBase = pending ? {
        pending,
        editions: Number(toBig(editionsRaw)),
        createdAt,
        revealBlock: toBig(revealBlockRaw),
        reArms: Number(toBig(reArmsRaw)),
        ready,
        expired,
        hasEligible,
      } : null

      // Eligibility and pick expiry are judged by the contract against BLOCK time. The dev fork
      // warps time forward, so the browser clock can be a day behind and would wrongly report
      // fresh tickets as ineligible and picks as unexpired.
      const latestBlock = await publicClient.getBlock()
      const nowTs = latestBlock.timestamp
      const cutoff = nextDrawBase ? nextDrawBase.createdAt : nowTs

      const [ticketIds, pickIds, claimablePrincipal] = await Promise.all([
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticketIdsOf', args: [account] }) as Promise<readonly bigint[]>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'pickIdsOf', args: [account] }) as Promise<readonly bigint[]>,
        publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'claimablePrincipal', args: [account] }) as Promise<bigint>,
      ])

      const myTickets: MyTicket[] = await Promise.all(ticketIds.map(async (id) => {
        const raw = await publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'tickets', args: [id] }) as
          readonly [Address, number | bigint, number | bigint]
        const purchaseTime = toBig(raw[1])
        const principal = toBig(raw[2])
        return { id, purchaseTime, principal, eligible: purchaseTime + eligibilityDelay <= cutoff }
      }))

      const myPicks: MyPick[] = await Promise.all(pickIds.map(async (id) => {
        const [raw, spent] = await Promise.all([
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'picks', args: [id] }) as Promise<readonly [Address, number | bigint]>,
          publicClient.readContract({ address: poolAddr, abi: poolAbi, functionName: 'pickSpent', args: [id] }) as Promise<boolean>,
        ])
        const expiresAt = toBig(raw[1])
        return { id, expiresAt, spent, expired: !spent && nowTs > expiresAt }
      }))

      const [vaultResult, eligibleTicketCount, historyResult] = await Promise.all([
        refreshVault(publicClient, poolAddr, deployment.seededDays),
        readEligibleTicketCount(publicClient, poolAddr, liveTicketCount, eligibilityDelay, cutoff),
        refreshHistory(publicClient, poolAddr, latestBlock.number),
      ])

      const nextDraw: DrawState | null = nextDrawBase ? {
        ...nextDrawBase,
        triggeringDay: historyResult.status === 'ok' ? historyResult.openTriggeringDay : null,
      } : null

      setConfig({
        pool: poolAddr, module: moduleAddr, ticketPrice, maxTickets, experimentEnded, endedAt,
        eligibilityDelay, pickWindow, maxDrawReArms, maxDrawEditions,
      })
      setStats({
        liveTicketCount, eligibleTicketCount, totalTicketPrincipal, poolAWeth,
        escrowYield, availableYield: quote.availableYield, isSolvent, principalFloor,
        mintCost: quote.mintCost, editionsRemaining: quote.editionsRemaining, amountRemaining: quote.amountRemaining,
        livePickCount, totalInventory,
      })
      setMe({ tickets: myTickets, picks: myPicks, claimablePrincipal })
      if (vaultResult.status === 'ok') {
        setVault(vaultResult.entries)
        setVaultStatus('ok')
      } else {
        // Keep whatever vault state was last successfully loaded — never fabricate "empty".
        setVaultStatus('error')
      }
      if (historyResult.status === 'ok') {
        setHistory(historyResult.records)
        setHistoryStatus('ok')
      } else {
        setHistoryStatus('error')
      }
      setDraw(nextDraw)
      // `now` re-exposes the freshest polled block timestamp verbatim rather than being
      // interpolated locally between polls: POLL_MS is only 4s, and the dev fork can jump in
      // large non-linear increments (evm_increaseTime), which local extrapolation would get
      // wrong immediately after a jump. Re-exposing the latest read is simpler and never drifts
      // further than one poll interval from the real chain state.
      setNow(nowTs)
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to load pool state')
    } finally {
      setLoading(false)
    }
  }, [deployment, publicClient, burner.address, refreshVault, refreshHistory])

  useEffect(() => {
    if (!deployment) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), POLL_MS)
    return () => window.clearInterval(timer)
    // refreshNonce lets actions force an immediate optimistic refresh outside the poll cadence.
  }, [deployment, refresh, refreshNonce])

  const requestRefresh = useCallback(() => setRefreshNonce((n) => n + 1), [])

  // ---- write actions (pool) -------------------------------------------------------------
  const runTx = useCallback(async (send: () => Promise<`0x${string}`>, label = 'transaction') => {
    const hash = await send()
    await waitForSuccess(burner.publicClient, hash, label)
    await refresh()
  }, [burner.publicClient, refresh])

  const actions = useMemo<PoolActions>(() => ({
    buyTickets: async (count) => {
      if (!deployment) return
      const value = config.ticketPrice * BigInt(count)
      await runTx(() => burner.walletClient.writeContract({
        address: deployment.pool, abi: poolAbi, functionName: 'buyTickets', args: [BigInt(count)], value,
        account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
      }))
    },
    rageQuit: async (ids) => {
      if (!deployment) return
      await runTx(() => burner.walletClient.writeContract({
        address: deployment.pool, abi: poolAbi, functionName: 'rageQuit', args: [ids.map(BigInt)],
        account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
      }))
    },
    withdraw: async () => {
      if (!deployment) return
      await runTx(() => burner.walletClient.writeContract({
        address: deployment.pool, abi: poolAbi, functionName: 'withdraw', args: [],
        account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
      }))
    },
    claimCanvas: async (pickId, day) => {
      if (!deployment) return
      await runTx(() => burner.walletClient.writeContract({
        address: deployment.pool, abi: poolAbi, functionName: 'claimCanvas', args: [BigInt(pickId), BigInt(day)],
        account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
      }))
    },
    resolveDraw: async () => {
      if (!deployment) return
      await runTx(() => burner.walletClient.writeContract({
        address: deployment.pool, abi: poolAbi, functionName: 'resolveDraw', args: [],
        account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
      }))
    },
  }), [deployment, config.ticketPrice, burner.walletClient, runTx])

  // ---- dev-only conveniences (anvil impersonation) --------------------------------------
  const devActions = useMemo<DevActions>(() => {
    const noop = async () => { /* dev harness not active */ }
    if (!deployment) return { advanceDay: noop, collectNow: noop, resolveNow: noop, fastForwardPickWindow: noop, fundMe: noop }

    const client = burner.publicClient

    // Paints one seed stroke on the currently-open BasePaint day as the impersonated real Brush
    // holder, then warps 24h — the exact "Empty canvas" workaround sim/dev.mjs uses, replicated
    // here so the dev toolbar can roll days forward from the browser. See sim/dev.mjs's
    // advanceOneDay() for the full reasoning.
    const paintAndAdvance = async () => {
      await impersonate(BRUSH_OWNER, rpcUrl)
      await setBalance(BRUSH_OWNER, parseEther('1'), rpcUrl)
      const today = await client.readContract({ address: deployment.basePaint, abi: basePaintAbi, functionName: 'today' }) as bigint
      const hash = await burner.walletClient.writeContract({
        address: deployment.basePaint, abi: basePaintAbi, functionName: 'paint',
        args: [today, BRUSH_TOKEN_ID, '0x000000' as `0x${string}`],
        account: BRUSH_OWNER, chain: devChain, gas: DEFAULT_GAS,
      })
      await waitForSuccess(client, hash, 'paint')
      await increaseTime(86400, rpcUrl)
    }

    return {
      advanceDay: async () => {
        await paintAndAdvance()
        requestRefresh()
      },
      collectNow: async () => {
        let quote = normalizeQuote(await client.readContract({ address: deployment.module, abi: moduleAbi, functionName: 'quoteCollection' }))

        if (quote.editions === 0n) {
          // Only the vault (smartVault) can deposit test yield — impersonate it, exactly like
          // sim/dev.mjs's vaultWallet.
          await impersonate(deployment.vault, rpcUrl)
          await setBalance(deployment.vault, parseEther('1'), rpcUrl)
          const hash = await burner.walletClient.writeContract({
            address: deployment.module, abi: moduleAbi, functionName: 'depositTestYieldETH', args: [],
            // Cover the shortfall generously: a nonzero-but-insufficient yield still buys nothing.
            value: parseEther(DEFAULT_TEST_YIELD_ETH), account: deployment.vault, chain: devChain, gas: DEFAULT_GAS,
          })
          await waitForSuccess(client, hash, 'depositTestYieldETH')
          quote = normalizeQuote(await client.readContract({ address: deployment.module, abi: moduleAbi, functionName: 'quoteCollection' }))
        }

        if (quote.editions === 0n) {
          await paintAndAdvance()
          quote = normalizeQuote(await client.readContract({ address: deployment.module, abi: moduleAbi, functionName: 'quoteCollection' }))
        }

        if (quote.editions === 0n) {
          throw new Error('collectNow: no affordable editions even after topping up test yield and advancing the day')
        }

        const attemptCollect = async () => {
          const hash = await burner.walletClient.writeContract({
            address: deployment.module, abi: moduleAbi, functionName: 'collectBasePaints', args: [],
            account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
          })
          // Now genuinely throws on revert, so the "Empty canvas" retry below actually triggers
          // instead of the collect silently appearing to succeed.
          await waitForSuccess(client, hash, 'collectBasePaints')
        }
        try {
          await attemptCollect()
        } catch {
          // quote.editions > 0 doesn't guarantee quote.day was ever painted: e.g. a prior time
          // warp made for an unrelated reason (ticket eligibility, pick-window fast-forward) can
          // cross a BasePaint day boundary and silently close a day nobody painted, which
          // mintLatest then reverts on with "Empty canvas". Paint-and-retry once, exactly like
          // sim/dev.mjs's seeding loop does proactively.
          await paintAndAdvance()
          await attemptCollect()
        }
        requestRefresh()
      },
      resolveNow: async () => {
        const pendingDrawRaw = await client.readContract({ address: deployment.pool, abi: poolAbi, functionName: 'pendingDraw' }) as
          readonly [bigint, bigint, number, number]
        const revealBlock = toBig(pendingDrawRaw[1])
        const current = await client.getBlockNumber()
        if (current <= revealBlock) await mine(revealBlock - current + 1n, rpcUrl)
        const hash = await burner.walletClient.writeContract({
          address: deployment.pool, abi: poolAbi, functionName: 'resolveDraw', args: [],
          account: burner.walletClient.account, chain: devChain, gas: DEFAULT_GAS,
        })
        await waitForSuccess(client, hash, 'resolveDraw')
        requestRefresh()
      },
      fastForwardPickWindow: async () => {
        const pickWindow = await client.readContract({ address: deployment.pool, abi: poolAbi, functionName: 'PICK_WINDOW' }) as bigint
        await increaseTime(Number(pickWindow) + 1, rpcUrl)
        requestRefresh()
      },
      fundMe: async () => {
        await setBalance(burner.address, parseEther('10'), rpcUrl)
        await burner.refresh()
        requestRefresh()
      },
    }
  }, [deployment, burner, rpcUrl, requestRefresh])

  return {
    loading: loading || !deploymentLoaded,
    error,
    now,
    config,
    stats,
    me,
    vault,
    vaultStatus,
    draw,
    history,
    historyStatus,
    actions,
    dev: devActions,
    refresh: requestRefresh,
  }
}
