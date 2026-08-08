import { useEffect, useMemo, useRef, useState } from 'react'
import { formatEther } from 'viem'
import { usePool, type DrawRecord, type MyPick, type VaultEntry } from '../usePool'
import { useBurner } from '../useBurner'
import './ticket.css'

// ---------------------------------------------------------------------------
// THE GOLDEN TICKET — wireframe-driven mobile skin. Marries Vault's dark ink
// field + dot-grid texture + aperture treatment with Terminal's monospace
// typographic discipline. Gold is scoped to exactly three places: the ticket
// card itself, the Buy button, and the active-tab underline — see ticket.css.
// Self-contained: no shared files beyond usePool()/useBurner(), no external
// fonts/images. Everything is scoped under .ticket-skin in ticket.css.
// ---------------------------------------------------------------------------

// ---- formatting helpers (all bigint-second math off usePool's `now`, never Date.now()) --------
const formatEth = (value: bigint, digits = 4): string =>
  Number(formatEther(value)).toLocaleString(undefined, { maximumFractionDigits: digits })

const shortAddr = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`

// ---- BasePaint wordmark, inlined from basepaint-app's public/brand/basepaint-logo-white.svg with
// the hardcoded white fill swapped for currentColor so it inherits the masthead's text color. -----
function BasePaintLogo({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 45 17"
      fill="none"
      role="img"
      aria-label="BasePaint"
      style={{ width: 90, height: 'auto', color: '#fff', shapeRendering: 'crispEdges' }}
    >
      <path fillRule="evenodd" clipRule="evenodd" d="M16.616 0.0486044L16.6159 1.80503H16.1711V2.59687H15.3401V3.4231H14.5092V4.24933H13.5952V3.4231H12.7643V2.5969H11.9334V1.68805H12.7643V0.861785H13.5952V0.105709L5.86365 0.251865L5.88284 1.25555L2.85465 1.31279L2.87384 2.31648L1.86453 2.33556L1.90288 4.34295L0.990165 4.3602L1.00935 5.36383L0 5.38292L0.0805389 9.5985L1.08991 9.57942L1.14745 12.5904L2.15689 12.5713L2.17608 13.5749L3.08876 13.5576L3.10795 14.5613L5.12672 14.5232L5.14591 15.5268L7.16459 15.4887L7.18378 16.4925L16.4699 16.3169L16.4468 15.1125L14.4282 15.1507L14.3936 13.3439L22.2666 13.1951L22.2858 14.1989L25.3139 14.1416L25.3331 15.1454L29.3704 15.069L29.3896 16.0726L33.4272 15.9963L33.4463 17L37.6856 16.9199L37.6665 15.9162L38.6757 15.8971L38.6527 14.6927L36.6341 14.7308L36.6149 13.7272L35.6055 13.7463L35.5901 12.9432L37.7055 12.9032L37.6825 11.6988L35.6637 11.737L35.6291 9.93044L38.6572 9.8732L38.6342 8.66878L37.6248 8.68786L37.6056 7.68428L36.5962 7.70336L36.5579 5.69586L34.5392 5.73402L34.52 4.73036L31.492 4.7876L31.4728 3.78397L28.3481 3.84304L28.3289 2.83924L25.3008 2.89648L25.2816 1.89289L22.2535 1.95014L22.2343 0.946441L19.2064 1.00368L19.1872 0L17.6541 0.0289802V0.920276H16.616V0.0486044ZM7.77884 2.51428V3.34052H6.94792V4.16678H6.11708V4.99302H5.28615V9.2068H6.11708V9.95016H5.28615V10.7764H4.45523V11.6853L7.03108 11.6855V10.8592H7.86192V10.033H9.44068V10.7764H8.60977V11.6853H9.52376V10.8592L11.1856 10.8592V10.033H12.0165V9.20679H12.8474V8.3806H13.6783V5.81928H12.8474V4.16678H12.0165V3.34052H10.3547V2.51428H7.77884Z" fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d="M40.6523 13.6508L39.643 13.6699L39.6238 12.6662L38.4125 12.6891L38.4356 13.8935L39.4449 13.8745L39.4641 14.8782L40.6753 14.8553L40.6523 13.6508Z" fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d="M42.4538 12.8135L42.4346 11.8099L41.4252 11.829L41.4022 10.6246L44.6322 10.5635L44.6743 12.7716L42.4538 12.8135Z" fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d="M39.3643 9.65908L40.5755 9.63618L40.5986 10.8406L39.3873 10.8635L39.3643 9.65908Z" fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d="M39.4795 15.6812L40.6907 15.6583L40.7137 16.8627L39.5025 16.8856L39.4795 15.6812Z" fill="currentColor" />
      <path fillRule="evenodd" clipRule="evenodd" d="M17.2773 16.3017L19.498 16.2597L19.4749 15.0553L17.2543 15.0972L17.2773 16.3017Z" fill="currentColor" />
    </svg>
  )
}

/// Formats a bigint unix-seconds timestamp as an absolute wall-clock string, e.g. "Thursday, 3:42 PM".
/// This is *display formatting* of a real epoch value already computed from `now` — not a
/// Date.now()-based duration, so it doesn't reintroduce the browser-clock drift bug.
function absoluteTime(seconds: bigint): string {
  return new Date(Number(seconds) * 1000).toLocaleString(undefined, {
    weekday: 'long', hour: 'numeric', minute: '2-digit',
  })
}

function formatCountdown(totalSeconds: number): { label: string; expired: boolean; urgent: boolean } {
  if (totalSeconds <= 0) return { label: 'expired', expired: true, urgent: false }
  const urgent = totalSeconds < 24 * 3600
  const d = Math.floor(totalSeconds / 86400)
  const h = Math.floor((totalSeconds % 86400) / 3600)
  const m = Math.floor((totalSeconds % 3600) / 60)
  if (d > 0) return { label: `${d}d ${h}h left`, expired: false, urgent }
  if (h > 0) return { label: `${h}h ${m}m left`, expired: false, urgent }
  return { label: `${Math.max(m, 1)}m left`, expired: false, urgent }
}

/// Relative "X ago" purely off two bigint unix-second values — both ultimately derived from
/// usePool's `now`/on-chain event timestamps, never Date.now().
function relativeAgo(atSeconds: bigint, nowSeconds: bigint): string {
  const diff = nowSeconds > atSeconds ? Number(nowSeconds - atSeconds) : 0
  if (diff < 10) return 'just now'
  if (diff < 60) return `${diff}s ago`
  const min = Math.floor(diff / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}

// ---- verbatim paper-and-ink.md §8 copy ----------------------------------------------------
// The numeric/time fragments inside these strings ("0.0026 ETH", "Thursday 3:42 PM", "Day #512")
// are placeholders in the source doc standing in for real computed values — substituted here with
// the pool's actual ticketPrice / eligibility time / target day so the copy is never wrong, while
// every surrounding word is reproduced exactly as written.
function thesisCopy(ticketPrice: bigint): string {
  const p = formatEth(ticketPrice)
  return `Park ${p} ETH. The interest buys real BasePaint canvases, and one ticket-holder gets to take one. Your ${p} ETH is yours to take back whenever you want.`
}
const REFUND_BLOCK_COPY = "Your refund is held for about 20 seconds. A draw is being decided right now, and the entrant list has to stay frozen while it does — otherwise people could leave and re-enter until they won. Nothing is at risk; your ETH is untouched."
const PICK_EXPIRED_COPY = "Your pick expired unused. The canvas you could have taken went back into the vault, so it's still there for whoever wins next."
const FAIRNESS_COPY = "NOBODY CAN RIG THIS. Every draw locks onto a future Base block before anyone can see it, and the winner comes from that block's hash. Anyone can recompute it."
function claimConfirmCopy(day: number): string {
  return `Take Day #${day}? This spends your pick. You'll own this canvas, and your pick is gone — you can't swap it later.`
}
function ineligibleDrawCopy(absoluteEligibleAt: string): string {
  return `A draw is running, but your tickets are still warming up — they're in from ${absoluteEligibleAt}. Nothing is lost: if nobody's eligible, the canvases just stay in the vault for the next draw.`
}

// ---------------------------------------------------------------------------
// Ledger entry model — merges real DrawRecord history (real seedHash / timestamps) with a locally
// observed diff feed for ticket/vault/principal changes that don't have their own history array.
// ---------------------------------------------------------------------------
interface LedgerEntry {
  id: string
  text: string
  at: bigint
}

function drawRecordText(rec: DrawRecord): string {
  if (rec.outcome === 'resolved') {
    const winners = rec.winners.length
    return `Draw resolved · ${rec.editions} edition${rec.editions === 1 ? '' : 's'} minted${winners > 0 ? ` · ${winners} winner${winners === 1 ? '' : 's'}` : ''}`
  }
  if (rec.outcome === 'skipped') return `Draw skipped · no eligible tickets that round`
  return `Draw re-armed · waiting for a fresh block`
}

interface DiffSnapshot {
  ticketCount: number
  vaultMap: Map<number, number>
  claimable: bigint
  pickIds: Set<string>
}

function useLedgerFeed(pool: ReturnType<typeof usePool>): LedgerEntry[] {
  const [diffEntries, setDiffEntries] = useState<LedgerEntry[]>([])
  const prevRef = useRef<DiffSnapshot | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    if (pool.loading) return
    const push = (text: string): LedgerEntry => {
      seqRef.current += 1
      return { id: `d-${seqRef.current}`, text, at: pool.now }
    }
    const vaultMap = new Map(pool.vault.map((v) => [v.day, v.amount]))
    const pickIds = new Set(pool.me.picks.map((p) => p.id.toString()))
    const prev = prevRef.current
    const fresh: LedgerEntry[] = []

    if (prev) {
      if (pool.me.tickets.length > prev.ticketCount) fresh.push(push(`${pool.me.tickets.length - prev.ticketCount} ticket(s) bought`))
      if (pool.me.tickets.length < prev.ticketCount) fresh.push(push(`Take my ETH back used — tickets refunded`))
      for (const [day, amount] of vaultMap) {
        const prevAmount = prev.vaultMap.get(day) ?? 0
        if (amount > prevAmount) fresh.push(push(prevAmount > 0 ? `Day #${day} topped up (+${amount - prevAmount})` : `Day #${day} banked into the vault`))
      }
      for (const [day, prevAmount] of prev.vaultMap) {
        if ((vaultMap.get(day) ?? 0) < prevAmount) fresh.push(push(`Canvas claimed from Day #${day}`))
      }
      for (const id of pickIds) {
        if (!prev.pickIds.has(id)) fresh.push(push(`You won a pick — choose a canvas`))
      }
      if (prev.claimable === 0n && pool.me.claimablePrincipal > 0n) fresh.push(push('Principal ready to withdraw'))
      if (prev.claimable > 0n && pool.me.claimablePrincipal === 0n) fresh.push(push('Principal withdrawn'))
    }

    prevRef.current = { ticketCount: pool.me.tickets.length, vaultMap, claimable: pool.me.claimablePrincipal, pickIds }
    if (fresh.length > 0) setDiffEntries((cur) => [...fresh, ...cur].slice(0, 40))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool.loading, pool.me.tickets.length, pool.vault, pool.me.picks, pool.me.claimablePrincipal])

  return useMemo(() => {
    const historyEntries: LedgerEntry[] = pool.history.map((rec, i) => ({
      id: `h-${rec.blockNumber}-${i}`,
      text: drawRecordText(rec),
      at: rec.timestamp,
    }))
    return [...diffEntries, ...historyEntries].sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0)).slice(0, 60)
  }, [diffEntries, pool.history])
}

// ---- polls the burner's own public client for the live block number, used only for the fairness
// readout's "blocks remaining" context — a real chain read, not a Date.now()-based estimate.
function useBlockNumber(client: { getBlockNumber: () => Promise<bigint> } | undefined | null): bigint | null {
  const [block, setBlock] = useState<bigint | null>(null)
  useEffect(() => {
    if (!client) return
    let cancelled = false
    const poll = async () => {
      try {
        const n = await client.getBlockNumber()
        if (!cancelled) setBlock(n)
      } catch { /* dev fork may be mid-restart; keep last known block */ }
    }
    void poll()
    const t = window.setInterval(() => void poll(), 4000)
    return () => { cancelled = true; window.clearInterval(t) }
  }, [client])
  return block
}

// ---------------------------------------------------------------------------
export default function TicketSkin() {
  const pool = usePool()
  const burner = useBurner()
  const blockNumber = useBlockNumber(burner.publicClient)
  const ledger = useLedgerFeed(pool)

  const { config, stats, me, vault, draw, now } = pool

  const [tab, setTab] = useState<'ledger' | 'vault' | 'picks'>('ledger')
  const [buyCount, setBuyCount] = useState(1)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [selectedTickets, setSelectedTickets] = useState<Set<number>>(new Set())
  const [openDay, setOpenDay] = useState<number | null>(null)
  const [modalPickId, setModalPickId] = useState<number | null>(null)
  const [confirmClaim, setConfirmClaim] = useState(false)
  const [expandedPick, setExpandedPick] = useState<string | null>(null)

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    setActionError(null)
    try {
      await fn()
    } catch (err) {
      setActionError(`${label} failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(null)
    }
  }

  // ---- derived position numbers ---------------------------------------------------------
  const eligibleMine = useMemo(() => me.tickets.filter((t) => t.eligible).length, [me.tickets])
  const armingMine = me.tickets.length - eligibleMine
  const totalEligible = Number(stats.eligibleTicketCount)
  const oddsPct = totalEligible > 0 ? (eligibleMine / totalEligible) * 100 : 0

  const ticketsRemaining = config.maxTickets > stats.liveTicketCount ? config.maxTickets - stats.liveTicketCount : 0n
  const maxBuyStep = Math.max(0, Math.min(10, Number(ticketsRemaining > 10n ? 10n : ticketsRemaining)))
  useEffect(() => { setBuyCount((c) => (maxBuyStep === 0 ? 0 : Math.min(Math.max(c, 1), maxBuyStep))) }, [maxBuyStep])

  const nextEligibleAt = now + config.eligibilityDelay
  const soonestArmingAt = useMemo(() => {
    const arming = me.tickets.filter((t) => !t.eligible)
    if (arming.length === 0) return null
    return arming.reduce((min, t) => {
      const at = t.purchaseTime + config.eligibilityDelay
      return min === null || at < min ? at : min
    }, null as bigint | null)
  }, [me.tickets, config.eligibilityDelay])

  const livePicks = useMemo(() => me.picks.filter((p) => !p.spent && !p.expired), [me.picks])
  const expiredUnspentPicks = useMemo(() => me.picks.filter((p) => !p.spent && p.expired), [me.picks])

  const selectedPrincipal = useMemo(
    () => me.tickets.filter((t) => selectedTickets.has(Number(t.id))).reduce((sum, t) => sum + t.principal, 0n),
    [me.tickets, selectedTickets],
  )

  const mintPct = stats.mintCost > 0n
    ? Math.min(100, Number((stats.availableYield * 10000n) / stats.mintCost) / 100)
    : 0
  const mintCapped = stats.editionsRemaining === 0n || stats.amountRemaining === 0n
  const canvasesInVault = vault.reduce((sum, v) => sum + v.amount, 0)

  const showWithdrawSlot = me.claimablePrincipal > 0n

  const openModal = (day: number, forPickId?: number) => {
    setOpenDay(day)
    const fallback = livePicks[0] ? Number(livePicks[0].id) : null
    setModalPickId(forPickId !== undefined ? forPickId : fallback)
    setConfirmClaim(false)
  }
  const closeModal = () => { setOpenDay(null); setModalPickId(null); setConfirmClaim(false) }

  const modalEntry = openDay !== null ? vault.find((v) => v.day === openDay) ?? null : null

  const doClaim = () => {
    if (openDay === null || modalPickId === null) return
    void run('claimCanvas', async () => {
      await pool.actions.claimCanvas(modalPickId, openDay)
      closeModal()
    })
  }

  const showFullPageLoading = pool.loading && config.pool === '0x0000000000000000000000000000000000000000' && vault.length === 0

  return (
    <div className="ticket-skin">
      <div className="tk-dotgrid" aria-hidden="true" />

      {/* ---------------------------------------------------------------- masthead */}
      <header className="tk-masthead">
        <BasePaintLogo className="tk-wordmark" />
        <div className="tk-wallet">
          <span className="tk-wallet-addr mono">{shortAddr(burner.address)}</span>
          <span className="tk-wallet-dot" aria-hidden="true" />
          <span className="tk-wallet-balance mono">{formatEth(burner.balance, 2)}ETH</span>
        </div>
      </header>

      <div className="tk-column">
        {pool.error && <div className="tk-banner tk-banner-error">{pool.error}</div>}
        {actionError && (
          <div className="tk-banner tk-banner-error">
            {actionError}
            <button className="tk-banner-dismiss" onClick={() => setActionError(null)} aria-label="Dismiss">×</button>
          </div>
        )}
        {!stats.isSolvent && (
          <div className="tk-banner tk-banner-danger">Pool is under review — solvency check failed. Withdrawals are the priority until this clears.</div>
        )}
        {config.experimentEnded && (
          <div className="tk-banner tk-banner-ended">
            Experiment ended{config.endedAt > 0n ? ` · ${absoluteTime(config.endedAt)}` : ''}. Buying is closed — taking your ETH back and withdrawing stay open.
          </div>
        )}

        {showFullPageLoading ? (
          <div className="tk-loading">
            <div className="tk-loading-spin" />
            Loading the vault…
          </div>
        ) : (
          <>
            {/* ------------------------------------------------------------ hero */}
            <section className="tk-hero">
              <h1 className="tk-hero-title">Park ETH.<br />Collect Basepaint for free.</h1>
              <p className="tk-thesis">{thesisCopy(config.ticketPrice)}</p>
            </section>

            {/* ------------------------------------------------------------ the golden ticket */}
            <section className="tk-ticket-wrap">
              <div className="tk-ticket">
                <div className="tk-ticket-notch tk-ticket-notch-left" aria-hidden="true" />
                <div className="tk-ticket-notch tk-ticket-notch-right" aria-hidden="true" />
                <span className="tk-ticket-label">Golden Ticket</span>

                {me.tickets.length === 0 ? (
                  <>
                    <div className="tk-ticket-count">0 <span>TICKETS</span></div>
                    <p className="tk-ticket-sub">your stake starts here</p>
                  </>
                ) : (
                  <>
                    <div className="tk-ticket-count">{me.tickets.length} <span>{me.tickets.length === 1 ? 'TICKET' : 'TICKETS'}</span></div>
                    <p className="tk-ticket-sub">
                      odds <strong>{eligibleMine} / {totalEligible}</strong>{totalEligible > 0 ? ` · ${oddsPct.toFixed(1)}%` : ''}
                    </p>
                    <div className="tk-ticket-breakdown mono">
                      <span>{eligibleMine} in the draw</span>
                      <span className="tk-ticket-breakdown-sep">·</span>
                      <span>{armingMine} arming</span>
                    </div>
                  </>
                )}

                <div className="tk-ticket-perf" aria-hidden="true" />

                {draw?.pending && me.tickets.length > 0 && eligibleMine === 0 && (
                  <p className="tk-ticket-note">{ineligibleDrawCopy(soonestArmingAt !== null ? absoluteTime(soonestArmingAt) : absoluteTime(nextEligibleAt))}</p>
                )}

                {!config.experimentEnded && (
                  <p className="tk-eligibility-note">
                    These become eligible <strong>{absoluteTime(nextEligibleAt)}</strong>.
                  </p>
                )}

                {showWithdrawSlot ? (
                  <button
                    className="tk-buy-btn tk-withdraw-btn"
                    disabled={busy !== null}
                    onClick={() => void run('withdraw', () => pool.actions.withdraw())}
                  >
                    Withdraw <span className="mono">{formatEth(me.claimablePrincipal)} ETH</span>
                  </button>
                ) : config.experimentEnded ? (
                  <p className="tk-ticket-note">Buying is closed. Take your ETH back or withdraw from the Picks tab.</p>
                ) : maxBuyStep === 0 ? (
                  <p className="tk-ticket-note">No more tickets available right now.</p>
                ) : (
                  <>
                    <div className="tk-stepper" role="group" aria-label="Ticket quantity">
                      <button type="button" onClick={() => setBuyCount((c) => Math.max(1, c - 1))} disabled={busy !== null} aria-label="Decrease">−</button>
                      <span className="mono">{buyCount}</span>
                      <button type="button" onClick={() => setBuyCount((c) => Math.min(maxBuyStep, c + 1))} disabled={busy !== null} aria-label="Increase">+</button>
                    </div>
                    <button
                      className="tk-buy-btn"
                      disabled={busy !== null || buyCount === 0}
                      onClick={() => void run('buyTickets', () => pool.actions.buyTickets(buyCount))}
                    >
                      Buy {buyCount} ticket{buyCount === 1 ? '' : 's'} · <span className="mono">{formatEth(config.ticketPrice * BigInt(buyCount))} ETH</span>
                    </button>
                  </>
                )}
              </div>
            </section>

            {/* ------------------------------------------------------------ how it works */}
            <section className="tk-how">
              <span className="tk-how-label">how it works</span>
              <div className="tk-stat-grid">
                <StatCard value={`${eligibleMine} / ${totalEligible}`} caption="your eligible tickets in the next draw" />
                <StatCard value={`${formatEth(stats.totalTicketPrincipal)} ETH`} caption="parked & fully refundable" />
                <StatCard value={`${mintPct.toFixed(0)}%`} caption={mintCapped ? 'to next canvas · 24h cap reached' : 'to next canvas'} />
                <StatCard value={`${canvasesInVault}`} caption="canvases in the vault, drawn from on every mint" />
              </div>
            </section>

            {/* ------------------------------------------------------------ tabs */}
            <nav className="tk-tabs" role="tablist" aria-label="Sections">
              {(['ledger', 'vault', 'picks'] as const).map((key) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={tab === key}
                  className={`tk-tab${tab === key ? ' active' : ''}`}
                  onClick={() => setTab(key)}
                >
                  {key === 'ledger' ? 'Ledger' : key === 'vault' ? 'Vault' : 'Picks'}
                </button>
              ))}
            </nav>

            <section className="tk-tab-body">
              {tab === 'ledger' && (
                <LedgerTab entries={ledger} now={now} historyStatus={pool.historyStatus} onRefresh={() => pool.refresh()} />
              )}
              {tab === 'vault' && (
                <VaultTab
                  vault={vault}
                  vaultStatus={pool.vaultStatus}
                  onRefresh={() => pool.refresh()}
                  onOpen={(day) => openModal(day)}
                />
              )}
              {tab === 'picks' && (
                <PicksTab
                  now={now}
                  picks={me.picks}
                  livePicks={livePicks}
                  expiredUnspentPicks={expiredUnspentPicks}
                  claimablePrincipal={me.claimablePrincipal}
                  tickets={me.tickets}
                  selectedTickets={selectedTickets}
                  onToggleTicket={(id) => setSelectedTickets((cur) => {
                    const next = new Set(cur)
                    if (next.has(id)) next.delete(id); else next.add(id)
                    return next
                  })}
                  selectedPrincipal={selectedPrincipal}
                  drawPending={Boolean(draw?.pending)}
                  drawReady={Boolean(draw?.ready)}
                  drawExpired={Boolean(draw?.expired)}
                  busy={busy}
                  onTakeEthBack={() => void run('rageQuit', async () => {
                    await pool.actions.rageQuit([...selectedTickets])
                    setSelectedTickets(new Set())
                  })}
                  onResolveDraw={() => void run('resolveDraw', () => pool.actions.resolveDraw())}
                  onWithdraw={() => void run('withdraw', () => pool.actions.withdraw())}
                  vault={vault}
                  expandedPick={expandedPick}
                  onToggleExpand={(id) => setExpandedPick((cur) => (cur === id ? null : id))}
                  onChooseCanvas={(pickId, day) => openModal(day, pickId)}
                  draw={draw}
                  maxDrawReArms={config.maxDrawReArms}
                  blockNumber={blockNumber}
                  history={pool.history}
                />
              )}
            </section>
          </>
        )}
      </div>

      {modalEntry && (
        <FullViewModal
          entry={modalEntry}
          livePicks={livePicks}
          pickId={modalPickId}
          onChoosePick={setModalPickId}
          confirming={confirmClaim}
          onStartConfirm={() => setConfirmClaim(true)}
          onCancelConfirm={() => setConfirmClaim(false)}
          onConfirmClaim={doClaim}
          busy={busy !== null}
          onClose={closeModal}
        />
      )}

      <footer className="tk-devbar">
        <span className="tk-dev-label">DEV</span>
        <button disabled={busy !== null} onClick={() => void run('advanceDay', () => pool.dev.advanceDay())}>advance day</button>
        <button disabled={busy !== null} onClick={() => void run('collectNow', () => pool.dev.collectNow())}>collect now</button>
        <button disabled={busy !== null} onClick={() => void run('resolveNow', () => pool.dev.resolveNow())}>resolve now</button>
        <button disabled={busy !== null} onClick={() => void run('fastForwardPickWindow', () => pool.dev.fastForwardPickWindow())}>ff pick window</button>
        <button disabled={busy !== null} onClick={() => void run('fundMe', () => pool.dev.fundMe())}>fund me</button>
        <button disabled={busy !== null} onClick={() => { burner.resetBurner(); pool.refresh() }}>reset burner</button>
        <button disabled={busy !== null} onClick={() => pool.refresh()}>refresh</button>
        {busy && <span className="tk-dev-busy">{busy}…</span>}
      </footer>
    </div>
  )
}

// ---------------------------------------------------------------------------
function StatCard({ value, caption }: { value: string; caption: string }) {
  return (
    <div className="tk-stat-card">
      <span className="tk-stat-value mono">{value}</span>
      <span className="tk-stat-caption">{caption}</span>
    </div>
  )
}

// ---------------------------------------------------------------------------
function Aperture({ entry, scale, label }: { entry: VaultEntry; scale: 'thumb' | 'full'; label?: string }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const imgRef = useRef<HTMLImageElement>(null)

  // A cached image can finish loading before React attaches onLoad, so promote it on mount if
  // it's already decoded — see VaultSkin's CanvasThumb for the same reasoning.
  useEffect(() => {
    const img = imgRef.current
    if (img?.complete && img.naturalWidth > 0) setStatus('ready')
  }, [entry.imageUrl])

  return (
    <div className="tk-aperture" data-scale={scale} data-state={status}>
      {status !== 'error' && (
        <img
          ref={imgRef}
          src={entry.imageUrl}
          alt={label ?? `BasePaint day ${entry.day}`}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('error')}
          style={{ opacity: status === 'ready' ? 1 : 0 }}
        />
      )}
      {status !== 'ready' && <div className="tk-aperture-fallback" aria-hidden="true" />}
    </div>
  )
}

// ---------------------------------------------------------------------------
function LedgerTab({ entries, now, historyStatus, onRefresh }: {
  entries: LedgerEntry[]
  now: bigint
  historyStatus: 'ok' | 'error'
  onRefresh: () => void
}) {
  if (historyStatus === 'error') {
    return (
      <div className="tk-tab-error">
        Ledger unavailable — the draw history scan failed. Recent activity below may be stale.
        <button onClick={onRefresh}>Retry</button>
      </div>
    )
  }
  if (entries.length === 0) {
    return <p className="tk-tab-empty">Nothing yet — activity appears as the pool moves.</p>
  }
  return (
    <ul className="tk-ledger">
      {entries.map((e) => (
        <li key={e.id} className="tk-ledger-row">
          <span className="tk-ledger-dot" aria-hidden="true" />
          <span className="tk-ledger-text">{e.text}</span>
          <span className="tk-ledger-time mono">{relativeAgo(e.at, now)}</span>
        </li>
      ))}
    </ul>
  )
}

// ---------------------------------------------------------------------------
function VaultTab({ vault, vaultStatus, onRefresh, onOpen }: {
  vault: VaultEntry[]
  vaultStatus: 'ok' | 'error'
  onRefresh: () => void
  onOpen: (day: number) => void
}) {
  if (vaultStatus === 'error') {
    return (
      <div className="tk-tab-error">
        Vault view unavailable — the on-chain scan failed. What's shown below may be out of date.
        <button onClick={onRefresh}>Retry</button>
      </div>
    )
  }
  if (vault.length === 0) {
    return <p className="tk-tab-empty">Nothing banked yet — the first collection fills this wall.</p>
  }
  return (
    <div className="tk-vault-grid">
      {vault.map((entry) => (
        <button type="button" key={entry.day} className="tk-vault-cell" onClick={() => onOpen(entry.day)} aria-label={`Open Day ${entry.day} full view`}>
          <Aperture entry={entry} scale="thumb" />
          <span className="tk-vault-cell-caption mono">DAY {entry.day} · ×{entry.amount}</span>
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
function PicksTab({
  now, picks, livePicks, expiredUnspentPicks, claimablePrincipal, tickets, selectedTickets, onToggleTicket,
  selectedPrincipal, drawPending, drawReady, drawExpired, busy, onTakeEthBack, onResolveDraw, onWithdraw,
  vault, expandedPick, onToggleExpand, onChooseCanvas, draw, maxDrawReArms, blockNumber, history,
}: {
  now: bigint
  picks: MyPick[]
  livePicks: MyPick[]
  expiredUnspentPicks: MyPick[]
  claimablePrincipal: bigint
  tickets: { id: bigint; principal: bigint; eligible: boolean }[]
  selectedTickets: Set<number>
  onToggleTicket: (id: number) => void
  selectedPrincipal: bigint
  drawPending: boolean
  drawReady: boolean
  drawExpired: boolean
  busy: string | null
  onTakeEthBack: () => void
  onResolveDraw: () => void
  onWithdraw: () => void
  vault: VaultEntry[]
  expandedPick: string | null
  onToggleExpand: (id: string) => void
  onChooseCanvas: (pickId: number, day: number) => void
  draw: ReturnType<typeof usePool>['draw']
  maxDrawReArms: number
  blockNumber: bigint | null
  history: DrawRecord[]
}) {
  const bankedDays = vault.filter((v) => v.amount > 0)
  const lastResolved = history.find((h) => h.outcome === 'resolved' && h.seedHash)
  const blocksRemaining = draw && blockNumber !== null
    ? (draw.revealBlock > blockNumber ? draw.revealBlock - blockNumber : 0n)
    : null

  return (
    <div className="tk-picks">
      <section className="tk-picks-section">
        <h3>Your picks ({picks.length})</h3>
        {picks.length === 0 && <p className="tk-tab-empty">No picks yet — win a draw to earn one.</p>}
        <ul className="tk-pick-list">
          {picks.map((p) => {
            const secondsLeft = Number(p.expiresAt - now)
            const cd = formatCountdown(secondsLeft)
            const key = p.id.toString()
            return (
              <li key={key} className={`tk-pick${p.spent ? ' spent' : cd.expired ? ' expired' : cd.urgent ? ' urgent' : ''}`}>
                <div className="tk-pick-row">
                  <span className="mono">#{key}</span>
                  <span>{p.spent ? 'used' : cd.expired ? 'expired unused' : <span className="mono">{cd.label}</span>}</span>
                  {!p.spent && !cd.expired && (
                    <button type="button" className="tk-pick-expand" onClick={() => onToggleExpand(key)}>
                      {expandedPick === key ? 'hide' : 'choose a canvas'}
                    </button>
                  )}
                </div>
                {!p.spent && cd.expired && <p className="tk-pick-note">{PICK_EXPIRED_COPY}</p>}
                {expandedPick === key && !p.spent && !cd.expired && (
                  <div className="tk-pick-choices">
                    {bankedDays.length === 0 && <span className="tk-tab-empty">Nothing banked yet.</span>}
                    {bankedDays.map((entry) => (
                      <button type="button" key={entry.day} className="tk-vault-cell tk-vault-cell-sm" onClick={() => onChooseCanvas(Number(p.id), entry.day)}>
                        <Aperture entry={entry} scale="thumb" />
                        <span className="tk-vault-cell-caption mono">DAY {entry.day} · ×{entry.amount}</span>
                      </button>
                    ))}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      <section className="tk-picks-section">
        <h3>Refundable principal</h3>
        <p className="tk-claimable-line mono">{formatEth(claimablePrincipal)} ETH claimable</p>
        <button className="tk-secondary-btn" disabled={busy !== null || claimablePrincipal === 0n} onClick={onWithdraw}>
          Withdraw
        </button>
      </section>

      <section className="tk-picks-section">
        <h3>Your tickets ({tickets.length})</h3>
        {tickets.length === 0 ? (
          <p className="tk-tab-empty">No tickets yet.</p>
        ) : (
          <ul className="tk-ticket-mini-list">
            {tickets.map((t) => {
              const isSelected = selectedTickets.has(Number(t.id))
              return (
                <li key={t.id.toString()} className={isSelected ? 'is-selected' : undefined}>
                  <label>
                    <input type="checkbox" checked={isSelected} onChange={() => onToggleTicket(Number(t.id))} />
                    <span className="mono">#{t.id.toString()}</span>
                    <span className="mono">{formatEth(t.principal)} ETH</span>
                    <span className={t.eligible ? 'tk-status-active' : 'tk-status-dim'}>{t.eligible ? 'in the draw' : 'arming'}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}

        {drawPending ? (
          <div className="tk-refund-block">
            <p>{REFUND_BLOCK_COPY}</p>
            <button
              className="tk-refund-block-btn"
              disabled={busy !== null || !(drawReady || drawExpired)}
              onClick={onResolveDraw}
            >
              Finish the draw and refund me
            </button>
          </div>
        ) : (
          <button
            className="tk-secondary-btn"
            disabled={busy !== null || selectedTickets.size === 0}
            onClick={onTakeEthBack}
          >
            Take my ETH back ({selectedTickets.size}) · <span className="mono">{formatEth(selectedPrincipal)} ETH</span>
          </button>
        )}
      </section>

      {expiredUnspentPicks.length > 0 && (
        <section className="tk-picks-section">
          <p className="tk-pick-note">{PICK_EXPIRED_COPY}</p>
        </section>
      )}

      <section className="tk-picks-section tk-fairness">
        <h3>How it's fair</h3>
        <p className="tk-fairness-copy">{FAIRNESS_COPY}</p>
        <div className="tk-fairness-grid mono">
          <div><span className="tk-fairness-label">seed source</span><span>{draw ? 'blockhash(revealBlock)' : lastResolved?.seedHash ? `${lastResolved.seedHash.slice(0, 10)}…` : '—'}</span></div>
          <div><span className="tk-fairness-label">re-arms</span><span>{draw ? `${draw.reArms}/${maxDrawReArms}` : '—'}</span></div>
          <div><span className="tk-fairness-label">reveal block</span><span>{draw ? draw.revealBlock.toString() : '—'}</span></div>
          <div><span className="tk-fairness-label">blocks to reveal</span><span>{blocksRemaining === null ? '—' : blocksRemaining.toString()}</span></div>
        </div>
      </section>
    </div>
  )
}

// ---------------------------------------------------------------------------
function FullViewModal({
  entry, livePicks, pickId, onChoosePick, confirming, onStartConfirm, onCancelConfirm, onConfirmClaim, busy, onClose,
}: {
  entry: VaultEntry
  livePicks: MyPick[]
  pickId: number | null
  onChoosePick: (id: number) => void
  confirming: boolean
  onStartConfirm: () => void
  onCancelConfirm: () => void
  onConfirmClaim: () => void
  busy: boolean
  onClose: () => void
}) {
  return (
    <div className="tk-modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="tk-modal" onClick={(e) => e.stopPropagation()}>
        <button className="tk-modal-close" onClick={onClose} aria-label="Close">×</button>
        <Aperture entry={entry} scale="full" label={`BasePaint day ${entry.day} full view`} />
        <div className="tk-modal-caption mono">DAY {entry.day} · ×{entry.amount}</div>

        {livePicks.length === 0 ? (
          <p className="tk-modal-note">You have no live picks to spend here.</p>
        ) : confirming ? (
          <div className="tk-claim-confirm">
            <p>{claimConfirmCopy(entry.day)}</p>
            <div className="tk-claim-confirm-actions">
              <button className="tk-secondary-btn" onClick={onCancelConfirm} disabled={busy}>Cancel</button>
              <button className="tk-buy-btn" onClick={onConfirmClaim} disabled={busy}>Yes, take it</button>
            </div>
          </div>
        ) : (
          <div className="tk-modal-claim">
            {livePicks.length > 1 && (
              <select
                className="tk-pick-select"
                value={pickId ?? ''}
                onChange={(e) => onChoosePick(Number(e.target.value))}
              >
                {livePicks.map((p) => (
                  <option key={p.id.toString()} value={p.id.toString()}>pick #{p.id.toString()}</option>
                ))}
              </select>
            )}
            <button className="tk-buy-btn" disabled={pickId === null} onClick={onStartConfirm}>
              Claim Day #{entry.day}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
