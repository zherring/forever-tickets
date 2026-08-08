import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  formatEther,
  http,
  isAddress,
  type Address,
  type Hash,
} from 'viem'
import { base } from 'viem/chains'
import {
  A_WETH, ZERO_ADDRESS, erc20Abi,
  moduleV2Abi, moduleV2Address, poolAbi, poolAddress, poolConfigured, poolDeployBlock,
} from './contractsV2'

const publicClient = createPublicClient({
  chain: base,
  transport: http(import.meta.env.VITE_BASE_RPC_URL || 'https://mainnet.base.org'),
})

// Public RPCs cap eth_getLogs to a limited block range, so full-history scans are chunked rather
// than windowed — a bounded lookback would let old, still-claimable draws fall out of the UI.
const LOG_CHUNK_BLOCKS = 10_000n

async function getEventsSinceDeploy<TEventName extends 'ArtBanked' | 'ArtDonated' | 'CanvasClaimed'>(eventName: TEventName, latest: bigint) {
  const events: Awaited<ReturnType<typeof publicClient.getContractEvents<typeof poolAbi, TEventName>>> = []
  for (let fromBlock = poolDeployBlock; fromBlock <= latest; fromBlock += LOG_CHUNK_BLOCKS) {
    const toBlock = fromBlock + LOG_CHUNK_BLOCKS - 1n > latest ? latest : fromBlock + LOG_CHUNK_BLOCKS - 1n
    const chunk = await publicClient.getContractEvents({ address: poolAddress, abi: poolAbi, eventName, fromBlock, toBlock })
    events.push(...chunk)
  }
  return events
}

type Quote = {
  day: bigint
  amountIn: bigint
  mintCost: bigint
  editions: bigint
  availableYield: bigint
  amountRemaining: bigint
  editionsRemaining: bigint
}

type PendingDraw = { createdAt: bigint, revealBlock: bigint, editions: bigint }
type ResolveStatus = { pending: boolean, ready: boolean, expired: boolean, hasEligible: boolean }
type PickInfo = { id: bigint, expiresAt: bigint, expired: boolean }
type InventoryDay = { day: bigint, amount: bigint }

type Snapshot = {
  ticketPrice: bigint
  maxTickets: bigint
  liveTicketCount: bigint
  poolAWeth: bigint
  escrowYield: bigint
  isSolvent: boolean
  experimentEnded: boolean
  endedAt: bigint
  totalInventory: bigint
  inventoryByDay: InventoryDay[]
  pendingDraw: PendingDraw
  status: ResolveStatus
  latestPickExpiry: bigint
  claimablePrincipal: bigint
  myTicketIds: bigint[]
  myPicks: PickInfo[]
  quote: Quote
  paused: boolean
  availableYield: bigint
}

type Preview = {
  label: string
  to: Address
  data: `0x${string}`
  value: bigint
  decoded: string
  functionName: string
  args: readonly unknown[]
}

const emptyQuote: Quote = {
  day: 0n, amountIn: 0n, mintCost: 0n, editions: 0n, availableYield: 0n, amountRemaining: 0n, editionsRemaining: 0n,
}

const emptySnapshot: Snapshot = {
  ticketPrice: 0n,
  maxTickets: 0n,
  liveTicketCount: 0n,
  poolAWeth: 0n,
  escrowYield: 0n,
  isSolvent: true,
  experimentEnded: false,
  endedAt: 0n,
  totalInventory: 0n,
  inventoryByDay: [],
  pendingDraw: { createdAt: 0n, revealBlock: 0n, editions: 0n },
  status: { pending: false, ready: false, expired: false, hasEligible: false },
  latestPickExpiry: 0n,
  claimablePrincipal: 0n,
  myTicketIds: [],
  myPicks: [],
  quote: emptyQuote,
  paused: true,
  availableYield: 0n,
}

const asBigInt = (value: unknown) => typeof value === 'bigint' ? value : 0n
const asAddress = (value: unknown) => typeof value === 'string' ? value as Address : ZERO_ADDRESS
const fmt = (value: bigint, digits = 5) => Number(formatEther(value)).toLocaleString(undefined, { maximumFractionDigits: digits })
const short = (address?: Address) => !address || address === ZERO_ADDRESS ? 'Unset' : `${address.slice(0, 6)}…${address.slice(-4)}`
const scan = (address: Address) => `https://basescan.org/address/${address}`
const fmtDate = (timestamp: bigint) => timestamp === 0n
  ? 'Not set'
  : new Date(Number(timestamp) * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

function normalizeQuote(value: unknown): Quote {
  if (Array.isArray(value)) {
    return {
      day: asBigInt(value[0]), amountIn: asBigInt(value[1]), mintCost: asBigInt(value[2]),
      editions: asBigInt(value[3]), availableYield: asBigInt(value[4]),
      amountRemaining: asBigInt(value[5]), editionsRemaining: asBigInt(value[6]),
    }
  }
  const quote = (value || {}) as Partial<Record<keyof Quote, unknown>>
  return {
    day: asBigInt(quote.day), amountIn: asBigInt(quote.amountIn), mintCost: asBigInt(quote.mintCost),
    editions: asBigInt(quote.editions), availableYield: asBigInt(quote.availableYield),
    amountRemaining: asBigInt(quote.amountRemaining), editionsRemaining: asBigInt(quote.editionsRemaining),
  }
}

export default function AppV2() {
  const [account, setAccount] = useState<Address>()
  const [snapshot, setSnapshot] = useState<Snapshot>(emptySnapshot)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [txHash, setTxHash] = useState<Hash>()
  const [buyCountInput, setBuyCountInput] = useState('1')
  const [selectedTickets, setSelectedTickets] = useState<Set<bigint>>(new Set())
  const [claimPickId, setClaimPickId] = useState('')
  const [claimDay, setClaimDay] = useState('')
  const [claimTo, setClaimTo] = useState('')

  const read = useCallback(async (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) => {
    try {
      return await publicClient.readContract({ address, abi, functionName, args } as never)
    } catch {
      return undefined
    }
  }, [])

  const loadInventoryByDay = useCallback(async (): Promise<InventoryDay[]> => {
    try {
      const latest = await publicClient.getBlockNumber()
      // Scan the pool's entire history in chunks rather than a bounded recent window — a fixed
      // lookback can let winners of older draws fall out of the picker before their 14-day claim
      // deadline, which is a fund-loss risk, not a cosmetic gap.
      const [banked, donated, claimed] = await Promise.all([
        getEventsSinceDeploy('ArtBanked', latest),
        getEventsSinceDeploy('ArtDonated', latest),
        getEventsSinceDeploy('CanvasClaimed', latest),
      ])
      const days = new Set<bigint>()
      for (const log of banked) if (typeof log.args.day === 'bigint') days.add(log.args.day)
      for (const log of donated) if (typeof log.args.day === 'bigint') days.add(log.args.day)
      for (const log of claimed) if (typeof log.args.day === 'bigint') days.add(log.args.day)
      const dayList = [...days].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
      const amounts = await Promise.all(dayList.map((day) => read(poolAddress, poolAbi, 'inventory', [day])))
      return dayList
        .map((day, index) => ({ day, amount: asBigInt(amounts[index]) }))
        .filter((entry) => entry.amount > 0n)
    } catch {
      return []
    }
  }, [read])

  const refresh = useCallback(async () => {
    if (!poolConfigured) return
    setLoading(true)
    try {
      const statusRaw = await read(poolAddress, poolAbi, 'resolveStatus') as readonly [boolean, boolean, boolean, boolean] | undefined
      const pendingDrawRaw = await read(poolAddress, poolAbi, 'pendingDraw') as readonly [bigint, bigint, number] | undefined
      const myTicketIds = account
        ? ((await read(poolAddress, poolAbi, 'ticketIdsOf', [account])) as readonly bigint[] | undefined ?? [])
        : []
      const myPickIds = account
        ? ((await read(poolAddress, poolAbi, 'pickIdsOf', [account])) as readonly bigint[] | undefined ?? [])
        : []
      const now = BigInt(Math.floor(Date.now() / 1000))
      const myPicks: PickInfo[] = await Promise.all(myPickIds.map(async (id) => {
        const raw = await read(poolAddress, poolAbi, 'picks', [id]) as readonly [Address, bigint] | undefined
        const expiresAt = asBigInt(raw?.[1])
        return { id, expiresAt, expired: expiresAt !== 0n && now > expiresAt }
      }))
      const inventoryByDay = await loadInventoryByDay()

      const next: Snapshot = {
        ticketPrice: asBigInt(await read(poolAddress, poolAbi, 'ticketPrice')),
        maxTickets: asBigInt(await read(poolAddress, poolAbi, 'maxTickets')),
        liveTicketCount: asBigInt(await read(poolAddress, poolAbi, 'liveTicketCount')),
        poolAWeth: asBigInt(await read(A_WETH, erc20Abi, 'balanceOf', [poolAddress])),
        escrowYield: asBigInt(await read(poolAddress, poolAbi, 'availableEscrowYield')),
        isSolvent: Boolean(await read(poolAddress, poolAbi, 'isSolvent')),
        experimentEnded: Boolean(await read(poolAddress, poolAbi, 'experimentEnded')),
        endedAt: asBigInt(await read(poolAddress, poolAbi, 'endedAt')),
        totalInventory: asBigInt(await read(poolAddress, poolAbi, 'totalInventory')),
        inventoryByDay,
        pendingDraw: pendingDrawRaw
          ? { createdAt: asBigInt(pendingDrawRaw[0]), revealBlock: asBigInt(pendingDrawRaw[1]), editions: asBigInt(pendingDrawRaw[2]) }
          : { createdAt: 0n, revealBlock: 0n, editions: 0n },
        status: statusRaw
          ? { pending: statusRaw[0], ready: statusRaw[1], expired: statusRaw[2], hasEligible: statusRaw[3] }
          : { pending: false, ready: false, expired: false, hasEligible: false },
        latestPickExpiry: asBigInt(await read(poolAddress, poolAbi, 'latestPickExpiry')),
        claimablePrincipal: account ? asBigInt(await read(poolAddress, poolAbi, 'claimablePrincipal', [account])) : 0n,
        myTicketIds: [...myTicketIds],
        myPicks,
        quote: normalizeQuote(await read(moduleV2Address, moduleV2Abi, 'quoteCollection')),
        paused: Boolean(await read(moduleV2Address, moduleV2Abi, 'collectionPaused')),
        availableYield: asBigInt(await read(moduleV2Address, moduleV2Abi, 'availableYield')),
      }
      setSnapshot(next)
      setSelectedTickets((current) => new Set([...current].filter((id) => next.myTicketIds.includes(id))))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load pool state')
    } finally {
      setLoading(false)
    }
  }, [account, read, loadInventoryByDay])

  useEffect(() => {
    if (!poolConfigured) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), 15_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const connect = async () => {
    if (!window.ethereum) return setError('No injected wallet found.')
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2105' }] })
    const addresses = await window.ethereum.request({ method: 'eth_requestAccounts' }) as Address[]
    setAccount(addresses[0])
  }

  const stage = (
    label: string,
    to: Address,
    abi: readonly unknown[],
    functionName: string,
    args: readonly unknown[] = [],
    value = 0n,
  ) => {
    try {
      const data = encodeFunctionData({ abi, functionName, args } as never)
      setPreview({ label, to, data, value, decoded: `${functionName}(${args.map(String).join(', ')})`, functionName, args })
      setTxHash(undefined)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Invalid transaction inputs')
    }
  }

  const submitPreview = async () => {
    if (!preview) return
    if (!account || !window.ethereum) return setError('Connect a wallet first.')
    try {
      setLoading(true)
      await publicClient.call({ account, to: preview.to, data: preview.data, value: preview.value })
      const wallet = createWalletClient({ account, chain: base, transport: custom(window.ethereum) })
      const hash = await wallet.sendTransaction({ account, chain: base, to: preview.to, data: preview.data, value: preview.value })
      setTxHash(hash)
      await publicClient.waitForTransactionReceipt({ hash })
      setPreview(undefined)
      await refresh()
    } catch (reason) {
      const walletError = reason as { shortMessage?: string, message?: string }
      setError(walletError.shortMessage || walletError.message || 'Transaction failed')
    } finally {
      setLoading(false)
    }
  }

  const buyCount = useMemo(() => {
    try {
      const count = BigInt(buyCountInput || '0')
      return count > 0n ? count : 0n
    } catch { return 0n }
  }, [buyCountInput])
  const buyValue = buyCount * snapshot.ticketPrice
  const capRemaining = snapshot.maxTickets > snapshot.liveTicketCount ? snapshot.maxTickets - snapshot.liveTicketCount : 0n

  const toggleTicket = (id: bigint) => {
    setSelectedTickets((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const claimableDays = snapshot.inventoryByDay
  // resolveDraw() does not require eligible entrants — with none, it just skips the draw and
  // unlocks (emits DrawSkipped, no revert) — so hasEligible must not gate the UI action.
  const canResolve = snapshot.status.pending && (snapshot.status.ready || snapshot.status.expired)

  if (!poolConfigured) {
    return (
      <main>
        <section className="notice"><span>V2 LOTTERY POOL</span>Set VITE_POOL_ADDRESS (and VITE_MODULE_V2_ADDRESS) in the app environment to load this interface.</section>
      </main>
    )
  }

  return (
    <main>
      <header>
        <a className="wordmark" href="https://basepaint.xyz/" target="_blank" rel="noreferrer"><span className="pixel" /> BasePaint · Lottery Pool</a>
        <nav>
          <a href="#pool">Pool</a><a href="#tickets">Tickets</a><a href="#vault">Vault</a><a href="#picks">Picks</a>
          <a href={scan(poolAddress)} target="_blank" rel="noreferrer">Basescan ↗</a>
        </nav>
        <div className="header-actions">
          <button className="wallet" onClick={() => void connect()}>{account ? short(account) : 'Connect wallet'}</button>
        </div>
      </header>

      <section className="notice"><span>UNAUDITED MAINNET BETA</span>Flat-price non-transferable tickets fund a shared art vault; every mint draws one 14-day pick.</section>

      {snapshot.experimentEnded && (
        <section className={'lifecycle ended'}>
          <div><strong>EXPERIMENT ENDED</strong><span>Ended {fmtDate(snapshot.endedAt)}</span></div>
          <p>Ticket sales and new draws are closed. Rage-quit, principal withdrawal, draw resolution and pick claims all stay open until every outstanding pick has had its full 14-day window.</p>
        </section>
      )}
      {error && <section className="error">{error}</section>}

      <section id="pool" className="panel">
        <div className="section-heading">
          <div><p className="eyebrow">TICKETS · AAVE ESCROW · SHARED VAULT</p><h2>Pool status</h2></div>
          <span className={snapshot.experimentEnded ? 'status ended' : snapshot.isSolvent ? 'status live' : 'status paused'}>{snapshot.experimentEnded ? 'ENDED' : snapshot.isSolvent ? 'SOLVENT' : 'INSOLVENT'}</span>
        </div>
        <div className="metric-grid four">
          <Metric label="Ticket price" value={`${fmt(snapshot.ticketPrice)} ETH`} />
          <Metric label="Sold / max tickets" value={`${snapshot.liveTicketCount} / ${snapshot.maxTickets}`} />
          <Metric label="Pool aWETH balance" value={`${fmt(snapshot.poolAWeth)} aWETH`} link={scan(poolAddress)} />
          <Metric label="Escrow yield available" value={`${fmt(snapshot.escrowYield)} WETH`} />
          <Metric label="Module collection" value={snapshot.paused ? 'Paused' : 'Active'} />
          <Metric label="Module available yield" value={`${fmt(snapshot.availableYield)} WETH`} />
          <Metric label="Next collect quote" value={`${snapshot.quote.editions.toString()} edition${snapshot.quote.editions === 1n ? '' : 's'}`} />
          <Metric label="Next collect spend" value={`${fmt(snapshot.quote.mintCost)} WETH`} />
        </div>
        <div className="actions">
          <button disabled={snapshot.quote.editions === 0n || loading} onClick={() => stage('Collect BasePaint', moduleV2Address, moduleV2Abi, 'collectBasePaints')}>Preview collect</button>
        </div>
      </section>

      <section id="tickets" className="panel dark">
        <div className="section-heading">
          <div><p className="eyebrow">FLAT PRICE · NON-TRANSFERABLE · 24H ELIGIBILITY DELAY</p><h2>Buy tickets</h2></div>
        </div>
        <div className="action-box">
          <label>Ticket count · {capRemaining.toString()} remaining<input value={buyCountInput} onChange={(event) => setBuyCountInput(event.target.value)} inputMode="numeric" /></label>
          <div className="actions">
            <button disabled={snapshot.experimentEnded || buyCount === 0n || buyCount > capRemaining || loading} onClick={() => stage(`Buy ${buyCount.toString()} ticket(s)`, poolAddress, poolAbi, 'buyTickets', [buyCount], buyValue)}>Buy {buyCount.toString()} ticket{buyCount === 1n ? '' : 's'} · {fmt(buyValue)} ETH</button>
          </div>
        </div>

        <div className="section-heading" style={{ marginTop: '50px' }}>
          <div><p className="eyebrow">{account ? short(account) : 'CONNECT A WALLET'}</p><h2>My tickets</h2></div>
        </div>
        {!account && <p className="ledger-copy">Connect a wallet to see your tickets, picks, and claimable principal.</p>}
        {account && snapshot.myTicketIds.length === 0 && <p className="ledger-copy">No live tickets for this wallet.</p>}
        {account && snapshot.myTicketIds.length > 0 && (
          <div className="ledger-list">
            {snapshot.myTicketIds.map((id) => (
              <label key={id.toString()} className="ledger-row">
                <span><input type="checkbox" checked={selectedTickets.has(id)} onChange={() => toggleTicket(id)} /> Ticket #{id.toString()}</span>
              </label>
            ))}
          </div>
        )}
        <div className="actions">
          <button className="danger" disabled={selectedTickets.size === 0 || loading} onClick={() => stage(`Rage quit ${selectedTickets.size} ticket(s)`, poolAddress, poolAbi, 'rageQuit', [[...selectedTickets]])}>Rage quit selected · {selectedTickets.size}</button>
          <button className="secondary" disabled={snapshot.claimablePrincipal === 0n || loading} onClick={() => stage('Withdraw principal', poolAddress, poolAbi, 'withdraw', [])}>Withdraw · {fmt(snapshot.claimablePrincipal)} ETH</button>
        </div>
      </section>

      <section id="vault" className="panel">
        <div className="section-heading">
          <div><p className="eyebrow">BANKED CANVASES · 14-DAY SHOP WINDOW</p><h2>The vault + draws</h2></div>
          <span className={canResolve ? 'status live' : snapshot.status.pending ? 'status paused' : 'status'}>{snapshot.status.pending ? (canResolve ? 'READY TO RESOLVE' : 'PENDING') : 'NO DRAW PENDING'}</span>
        </div>
        <div className="metric-grid four">
          <Metric label="Total inventory" value={`${snapshot.totalInventory} canvas${snapshot.totalInventory === 1n ? '' : 'es'}`} />
          <Metric label="Pending draw editions" value={snapshot.pendingDraw.editions.toString()} />
          <Metric label="Pending draw reveal block" value={snapshot.pendingDraw.revealBlock === 0n ? 'None' : snapshot.pendingDraw.revealBlock.toString()} />
          <Metric label="Latest pick expiry" value={fmtDate(snapshot.latestPickExpiry)} />
        </div>
        {claimableDays.length > 0 && (
          <div className="ledger-list" style={{ marginTop: '30px' }}>
            {claimableDays.map(({ day, amount }) => (
              <LedgerRow key={day.toString()} label={`Day ${day.toString()}`} value={`${amount.toString()} available`} />
            ))}
          </div>
        )}
        <div className="actions">
          <button disabled={!canResolve || loading} onClick={() => stage('Resolve draw', poolAddress, poolAbi, 'resolveDraw', [])}>Resolve draw</button>
        </div>
      </section>

      <section id="picks" className="panel dark">
        <div className="section-heading">
          <div><p className="eyebrow">14-DAY USE-IT-OR-LOSE-IT</p><h2>My picks</h2></div>
        </div>
        {account && snapshot.myPicks.length === 0 && <p className="ledger-copy">No live picks for this wallet.</p>}
        {account && snapshot.myPicks.length > 0 && (
          <div className="ledger-list">
            {snapshot.myPicks.map((pick) => (
              <LedgerRow key={pick.id.toString()} label={`Pick #${pick.id.toString()}`} value={pick.expired ? 'Expired' : `Expires ${fmtDate(pick.expiresAt)}`} />
            ))}
          </div>
        )}
        <div className="action-box">
          <label>Pick ID<input value={claimPickId} onChange={(event) => setClaimPickId(event.target.value)} placeholder="Pick ID" inputMode="numeric" /></label>
          <label>Day to claim<select value={claimDay} onChange={(event) => setClaimDay(event.target.value)}>
            <option value="">Select a banked day</option>
            {claimableDays.map(({ day, amount }) => <option key={day.toString()} value={day.toString()}>Day {day.toString()} · {amount.toString()} available</option>)}
          </select></label>
          <label>Alternate recipient (optional)<input value={claimTo} onChange={(event) => setClaimTo(event.target.value)} placeholder="0x…" /></label>
          <div className="actions">
            <button
              disabled={!claimPickId || !claimDay || loading}
              onClick={() => {
                const pickId = BigInt(claimPickId)
                const day = BigInt(claimDay)
                if (claimTo && isAddress(claimTo)) {
                  stage(`Claim pick #${claimPickId} → day ${claimDay}`, poolAddress, poolAbi, 'claimCanvas', [pickId, day, claimTo as Address])
                } else {
                  stage(`Claim pick #${claimPickId} → day ${claimDay}`, poolAddress, poolAbi, 'claimCanvas', [pickId, day])
                }
              }}
            >Claim canvas</button>
          </div>
        </div>
      </section>

      {preview && <section className="preview">
        <div className="section-heading"><div><p className="eyebrow">DECODED PREVIEW</p><h2>{preview.label}</h2></div><button className="close" onClick={() => setPreview(undefined)}>×</button></div>
        <dl><dt>Network</dt><dd>Base · 8453</dd><dt>Target</dt><dd><a href={scan(preview.to)} target="_blank" rel="noreferrer">{preview.to}</a></dd><dt>Call</dt><dd>{preview.decoded}</dd><dt>Value</dt><dd>{fmt(preview.value)} ETH</dd><dt>Calldata</dt><dd className="calldata">{preview.data}</dd></dl>
        <button disabled={!account || loading} onClick={() => void submitPreview()}>{loading ? 'Simulating…' : account ? 'Simulate and send' : 'Connect wallet to send'}</button>
      </section>}

      {txHash && <section className="success">Transaction confirmed. <a href={`https://basescan.org/tx/${txHash}`} target="_blank" rel="noreferrer">View on Basescan ↗</a></section>}
      <footer><span>Forever Ticket Pool · founder-operated beta</span><span>{loading ? 'Refreshing Base…' : 'Onchain state refreshes every 15 seconds'}</span></footer>
    </main>
  )
}

function Metric({ label, value, link }: { label: string, value: string, link?: string }) {
  return <div className="metric"><span>{label}</span>{link ? <a href={link} target="_blank" rel="noreferrer">{value} ↗</a> : <strong>{value}</strong>}</div>
}

function LedgerRow({ label, value }: { label: string, value: string }) {
  return <div className="ledger-row"><span>{label}</span><strong>{value}</strong></div>
}
