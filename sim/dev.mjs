// Persistent, seeded Anvil fork for local app development against the v2 lottery pool
// (ForeverTicketPool + YieldCollectorModuleV2).
//
// Unlike sim/simulate.mjs (which drives a full compressed-time lifecycle and then exits), this
// script only runs the "setup" half — deploy, runbook, seed the vault with real BasePaint
// canvases, seed a few ticket holders — writes app/public/dev-deployment.json describing what it
// deployed, and then HOLDS THE PROCESS OPEN so the fork keeps running for the app to talk to.
//
// Vault seeding pulls editions from REAL, ALREADY-PAINTED PAST BasePaint days rather than
// warping the clock forward to manufacture new ones: the fork is pinned at a block where
// BasePaint's real `today()` is a fixed value, so any "day" after that point has no real artwork
// (basepaint.xyz/api/art/image 404s for it) and no real painter to have earned editions of it. A
// fork can move already-minted state between holders, though, so instead we verify a handful of
// recent past days actually have fetchable artwork, find a real holder of that day's edition via
// its `Painted` mint-credit event, impersonate them, and transfer a few editions straight into the
// SmartVault before donating them into the pool via the normal donateArt() path. See seedVault()
// below for the full flow.
//
// Usage: BASE_RPC_URL=<rpc> node sim/dev.mjs   (normally invoked via sim/dev.sh)
// DEV_RPC_URL overrides the anvil RPC endpoint (defaults to http://127.0.0.1:8546); used to point
// this script at a fork on a non-default port, e.g. when a dev fork is already running on 8546.

import { readFileSync, statSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { execSync } from 'node:child_process'
import {
  createPublicClient,
  createWalletClient,
  http,
  defineChain,
  parseEther,
  formatEther,
  parseEventLogs,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, 'out')
const RPC_URL = process.env.DEV_RPC_URL || 'http://127.0.0.1:8546'
const DEPLOYMENT_JSON = path.join(ROOT, 'app', 'public', 'dev-deployment.json')

// ---------------------------------------------------------------------------
// Real Base mainnet addresses (cross-checked against src/MainnetAddresses.sol).
// ---------------------------------------------------------------------------
const ADDR = {
  BASEPAINT: '0xBa5e05cb26b78eDa3A2f8e3b3814726305dcAc83',
  BASEPAINT_REWARDS: '0xaff1A9E200000061fC3283455d8B0C7e3e728161',
  WETH: '0x4200000000000000000000000000000000000006',
  AAVE_POOL: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  AWETH: '0xD4a0e0b9149BCee3C920d2E00b5dE09138fd8bb7',
}

// ---------------------------------------------------------------------------
// Artifact loading (build first if out/ is missing or stale) — identical to simulate.mjs.
// ---------------------------------------------------------------------------
function newestMtime(dir, exts) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtime(full, exts))
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      newest = Math.max(newest, statSync(full).mtimeMs)
    }
  }
  return newest
}

function ensureBuild() {
  const requiredArtifacts = [
    path.join(OUT, 'ForeverTicketPool.sol', 'ForeverTicketPool.json'),
    path.join(OUT, 'YieldCollectorModuleV2.sol', 'YieldCollectorModuleV2.json'),
    path.join(OUT, 'Mocks.sol', 'MockSmartVault.json'),
  ]
  const missing = requiredArtifacts.some((p) => !existsSync(p))
  let stale = false
  if (!missing) {
    const oldestArtifact = Math.min(...requiredArtifacts.map((p) => statSync(p).mtimeMs))
    const newestSource = Math.max(
      existsSync(path.join(ROOT, 'src')) ? newestMtime(path.join(ROOT, 'src'), ['.sol']) : 0,
      existsSync(path.join(ROOT, 'test')) ? newestMtime(path.join(ROOT, 'test'), ['.sol']) : 0,
    )
    stale = newestSource > oldestArtifact
  }
  if (missing || stale) {
    console.log(`[dev] out/ ${missing ? 'missing' : 'possibly stale'} — running forge build...`)
    try {
      execSync('forge build', { cwd: ROOT, stdio: 'pipe' })
      console.log('[dev] forge build ok')
    } catch (err) {
      process.stderr.write(err.stdout ?? '')
      process.stderr.write(err.stderr ?? '')
      throw new Error('forge build failed')
    }
  }
}

function loadArtifact(relPath) {
  return JSON.parse(readFileSync(path.join(OUT, relPath), 'utf8'))
}

ensureBuild()

const poolArtifact = loadArtifact('ForeverTicketPool.sol/ForeverTicketPool.json')
const moduleArtifact = loadArtifact('YieldCollectorModuleV2.sol/YieldCollectorModuleV2.json')
const vaultArtifact = loadArtifact('Mocks.sol/MockSmartVault.json')
const basePaintCore = loadArtifact('ExternalInterfaces.sol/IBasePaint.json').abi

// BasePaint is a real ERC1155 on mainnet; our IBasePaint interface only declares what the pool
// needs, so hand-add the pieces the dev seeding flow below needs directly against the real
// contract: the ERC1155 approval call the vault makes for donations, the epoch bookkeeping used
// to estimate a past day's block range, and the `Painted` event (emitted once per stroke, with
// `author` credited editions of that day) used to find a real holder of a given day's edition.
const basePaintExtra = [
  {
    type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable',
    inputs: [{ name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }], outputs: [],
  },
  {
    type: 'function', name: 'startedAt', stateMutability: 'view',
    inputs: [], outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function', name: 'epochDuration', stateMutability: 'view',
    inputs: [], outputs: [{ type: 'uint256' }],
  },
  {
    type: 'event', name: 'Painted',
    inputs: [
      { name: 'day', type: 'uint256', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: false },
      { name: 'author', type: 'address', indexed: false },
      { name: 'pixels', type: 'bytes', indexed: false },
    ],
  },
]
const basePaintAbi = [...basePaintCore, ...basePaintExtra]
const paintedEvent = basePaintExtra.find((e) => e.type === 'event' && e.name === 'Painted')

const poolAbi = poolArtifact.abi
const moduleAbi = moduleArtifact.abi
const vaultAbi = vaultArtifact.abi

// ---------------------------------------------------------------------------
// Chain / clients.
// ---------------------------------------------------------------------------
const anvilBase = defineChain({
  id: 8453,
  name: 'anvil-base-fork',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
})

const publicClient = createPublicClient({ chain: anvilBase, transport: http(RPC_URL) })

function freshWallet() {
  const pk = generatePrivateKey()
  const account = privateKeyToAccount(pk)
  return createWalletClient({ account, chain: anvilBase, transport: http(RPC_URL) })
}

function impersonatedWallet(address) {
  return createWalletClient({ account: address, chain: anvilBase, transport: http(RPC_URL) })
}

// ---------------------------------------------------------------------------
// Anvil RPC helpers.
// ---------------------------------------------------------------------------
async function rpc(method, params = []) {
  return publicClient.request({ method, params })
}
async function setBalance(address, ethAmount) {
  const hex = `0x${parseEther(String(ethAmount)).toString(16)}`
  await rpc('anvil_setBalance', [address, hex])
}
async function impersonate(address) {
  await rpc('anvil_impersonateAccount', [address])
}
async function stopImpersonating(address) {
  await rpc('anvil_stopImpersonatingAccount', [address])
}
async function increaseTimeAndMine(seconds) {
  await rpc('evm_increaseTime', [Number(seconds)])
  await rpc('evm_mine', [])
}

async function blockNumber() {
  return publicClient.getBlockNumber()
}

// ---------------------------------------------------------------------------
// Tx / read helpers.
// ---------------------------------------------------------------------------
const DEFAULT_GAS = 4_000_000n

async function write(wallet, params, label) {
  const hash = await wallet.writeContract({ gas: DEFAULT_GAS, ...params })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') {
    throw new Error(`${label ?? params.functionName} reverted (tx ${hash})`)
  }
  return receipt
}

async function deploy(wallet, artifact, args, label) {
  const hash = await wallet.deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args,
    account: wallet.account,
    chain: anvilBase,
  })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success' || !receipt.contractAddress) {
    throw new Error(`deploy ${label ?? ''} failed (tx ${hash})`)
  }
  return receipt.contractAddress
}

function decode(abi, receipt, eventName) {
  return parseEventLogs({ abi, logs: receipt.logs, eventName })
}

// ---------------------------------------------------------------------------
// Shared state.
// ---------------------------------------------------------------------------
const ctx = {
  vault: undefined,
  pool: undefined,
  module: undefined,
  vaultWallet: undefined,
  deployer: undefined,
  ticketPrice: undefined,
  seededDays: [],
}

// ---------------------------------------------------------------------------
// Step 1-3: deploy + runbook.
// ---------------------------------------------------------------------------
const TICKET_PRICE = 2_600_000_000_000_000n // 0.0026 ether
const MAX_TICKETS = 100n

async function setup() {
  const deployer = freshWallet()
  await setBalance(deployer.account.address, 5)
  ctx.deployer = deployer

  const vault = await deploy(deployer, vaultArtifact, [], 'MockSmartVault')
  await setBalance(vault, 20)
  ctx.vault = vault

  const pool = await deploy(
    deployer,
    poolArtifact,
    [vault, ADDR.BASEPAINT, ADDR.BASEPAINT_REWARDS, ADDR.WETH, ADDR.AWETH, ADDR.AAVE_POOL],
    'ForeverTicketPool',
  )
  ctx.pool = pool

  const module = await deploy(
    deployer,
    moduleArtifact,
    [vault, ADDR.WETH, ADDR.AWETH, ADDR.AAVE_POOL, ADDR.BASEPAINT, ADDR.BASEPAINT_REWARDS, pool, vault],
    'YieldCollectorModuleV2',
  )
  ctx.module = module

  await impersonate(vault)
  const vaultWallet = impersonatedWallet(vault)
  ctx.vaultWallet = vaultWallet

  console.log(`[dev] deployed vault=${vault} pool=${pool} module=${module}`)

  await write(vaultWallet, { address: pool, abi: poolAbi, functionName: 'authorizeModule', args: [module] }, 'authorizeModule')
  await write(
    vaultWallet,
    { address: pool, abi: poolAbi, functionName: 'fundRoundingReserve', value: 1_000_000_000n },
    'fundRoundingReserve',
  )
  await write(vaultWallet, { address: vault, abi: vaultAbi, functionName: 'enableModule', args: [module] }, 'enableModule')

  await write(
    vaultWallet,
    { address: module, abi: moduleAbi, functionName: 'depositPrincipalETH', value: parseEther('10') },
    'depositPrincipalETH',
  )

  const hardMaxAmount = await publicClient.readContract({ address: module, abi: moduleAbi, functionName: 'HARD_MAX_AMOUNT' })
  const hardMaxEditions = await publicClient.readContract({ address: module, abi: moduleAbi, functionName: 'HARD_MAX_EDITIONS' })
  await write(
    vaultWallet,
    { address: module, abi: moduleAbi, functionName: 'setOperationalLimits', args: [hardMaxAmount, hardMaxEditions] },
    'setOperationalLimits',
  )

  await write(vaultWallet, { address: module, abi: moduleAbi, functionName: 'unpauseCollection' }, 'unpauseCollection')

  await write(
    vaultWallet,
    { address: pool, abi: poolAbi, functionName: 'setTicketConfig', args: [TICKET_PRICE, MAX_TICKETS] },
    'setTicketConfig',
  )
  ctx.ticketPrice = TICKET_PRICE

  console.log(
    `[dev] runbook complete: maxAmount=${formatEther(hardMaxAmount)}ETH maxEditions=${hardMaxEditions} ` +
    `ticketPrice=${formatEther(TICKET_PRICE)}ETH maxTickets=${MAX_TICKETS}`,
  )
}

// ---------------------------------------------------------------------------
// Step 4: seed the vault with donated canvases from several REAL, already-painted past BasePaint
// days (not future days manufactured by warping the clock — see the file header comment).
// ---------------------------------------------------------------------------
const SEED_DAY_TARGET = 6            // stop once this many distinct days are successfully seeded
const SEED_CANDIDATE_LOOKBACK = 10   // consider up to this many days immediately before today()
const SEED_AMOUNTS = [3n, 1n, 2n, 3n, 1n, 2n, 3n, 1n, 2n, 1n] // varying editions per seeded day
const HOLDER_SEARCH_BLOCK_PAD = 10_000n
const HOLDER_SEARCH_CHUNK_BLOCKS = 10_000n
const AVG_BLOCK_TIME_S = 2n // Base mainnet's approximate block time, used only to bound a log search
const HOLDER_SEARCH_MAX_CANDIDATES = 25 // bounded cap on distinct `author` addresses checked per day

// Real, already-fetchable artwork is the ground truth for "did this day actually get painted" —
// checked live over the network rather than assumed from block/day arithmetic.
async function hasRealArtwork(day) {
  try {
    const res = await fetch(`https://basepaint.xyz/api/art/image?day=${day}`)
    await res.arrayBuffer().catch(() => {}) // drain the body; script is short-lived either way
    return res.status === 200
  } catch (err) {
    console.log(`[dev]   artwork check for day ${day} failed: ${err?.message ?? err}`)
    return false
  }
}

// Finds a real mainnet address that (as of the fork block) holds a nonzero balance of a past
// day's edition. BasePaint emits `Painted(day indexed, tokenId, author, pixels)` once per stroke,
// crediting `author` with editions of that day, so we search that indexed-by-day event over the
// day's approximate real-world block range (estimated from BasePaint's own startedAt/epochDuration
// against the fork's current block/timestamp, padded generously) and confirm on-chain balance.
async function findHolder(day, epoch) {
  const dayStart = epoch.startedAt + day * epoch.epochDuration
  const dayEnd = dayStart + epoch.epochDuration
  const estFrom = epoch.currentBlock - (epoch.currentTs - dayStart) / AVG_BLOCK_TIME_S
  const estTo = epoch.currentBlock - (epoch.currentTs - dayEnd) / AVG_BLOCK_TIME_S
  const fromBlock = estFrom > HOLDER_SEARCH_BLOCK_PAD ? estFrom - HOLDER_SEARCH_BLOCK_PAD : 0n
  const toBlockRaw = estTo + HOLDER_SEARCH_BLOCK_PAD
  const toBlock = toBlockRaw > epoch.currentBlock ? epoch.currentBlock : toBlockRaw
  if (fromBlock > toBlock) return null

  const candidates = new Set()
  let chunk = HOLDER_SEARCH_CHUNK_BLOCKS
  let start = fromBlock
  while (start <= toBlock && candidates.size === 0) {
    const end = start + chunk - 1n > toBlock ? toBlock : start + chunk - 1n
    try {
      const logs = await publicClient.getLogs({
        address: ADDR.BASEPAINT,
        event: paintedEvent,
        args: { day },
        fromBlock: start,
        toBlock: end,
      })
      for (const log of logs) {
        if (log.args?.author) candidates.add(log.args.author)
        if (candidates.size >= HOLDER_SEARCH_MAX_CANDIDATES) break
      }
      start = end + 1n
    } catch (err) {
      if (chunk > 1_000n) {
        chunk = chunk / 2n
        continue
      }
      console.log(`[dev]   Painted log query failed for day ${day} blocks [${start},${end}]: ${err?.shortMessage ?? err?.message ?? err}`)
      start = end + 1n
    }
  }

  for (const addr of candidates) {
    const balance = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [addr, day] })
    if (balance > 0n) return { holder: addr, balance }
  }
  return null
}

async function seedVault() {
  const [startedAt, epochDuration, today] = await Promise.all([
    publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'startedAt' }),
    publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'epochDuration' }),
    publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'today' }),
  ])
  const currentBlock = await blockNumber()
  const currentBlockData = await publicClient.getBlock({ blockNumber: currentBlock })
  const epoch = { startedAt, epochDuration, currentBlock, currentTs: currentBlockData.timestamp }

  console.log(`[dev] BasePaint today=${today} — scanning up to ${SEED_CANDIDATE_LOOKBACK} real past days for fetchable art + a holder...`)

  let approved = false
  let amountIdx = 0

  for (let i = 1; i <= SEED_CANDIDATE_LOOKBACK && ctx.seededDays.length < SEED_DAY_TARGET; i++) {
    const day = today - BigInt(i)
    if (day <= 0n) break

    if (!(await hasRealArtwork(day))) {
      console.log(`[dev] SKIP day ${day}: basepaint.xyz/api/art/image 404s (no real artwork)`)
      continue
    }

    const found = await findHolder(day, epoch)
    if (!found) {
      console.log(`[dev] SKIP day ${day}: no on-chain holder found in searched block range`)
      continue
    }

    const wantAmount = SEED_AMOUNTS[amountIdx % SEED_AMOUNTS.length]
    amountIdx++
    const amount = found.balance < wantAmount ? found.balance : wantAmount

    try {
      await impersonate(found.holder)
      await setBalance(found.holder, 1)
      const holderWallet = impersonatedWallet(found.holder)

      await write(
        holderWallet,
        { address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'safeTransferFrom', args: [found.holder, ctx.vault, day, amount, '0x'] },
        `holder->vault safeTransferFrom(day ${day})`,
      )
      await stopImpersonating(found.holder)

      if (!approved) {
        await write(
          ctx.vaultWallet,
          { address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'setApprovalForAll', args: [ctx.pool, true] },
          'vault.setApprovalForAll',
        )
        approved = true
      }

      await write(
        ctx.vaultWallet,
        { address: ctx.pool, abi: poolAbi, functionName: 'donateArt', args: [day, amount] },
        `donateArt(day ${day})`,
      )

      ctx.seededDays.push(Number(day))
      console.log(`[dev] seeded day ${day}: donated ${amount} editions from real holder ${found.holder}`)
    } catch (err) {
      console.log(`[dev] SKIP day ${day}: seeding failed (${err?.shortMessage ?? err?.message ?? err})`)
    }
  }

  if (ctx.seededDays.length === 0) {
    console.log('[dev] WARNING: no days were successfully seeded into the vault — gallery will be empty.')
  } else {
    console.log(`[dev] seeded ${ctx.seededDays.length} real day(s) into the vault: [${ctx.seededDays.join(', ')}]`)
  }
}

// ---------------------------------------------------------------------------
// Step 5: buy tickets from a few actors, then warp so they become eligible.
// ---------------------------------------------------------------------------
async function seedTickets() {
  const plan = [['actorA', 5n], ['actorB', 3n], ['actorC', 2n]]
  for (const [name, count] of plan) {
    const wallet = freshWallet()
    await setBalance(wallet.account.address, 1)
    const value = ctx.ticketPrice * count
    const receipt = await write(
      wallet,
      { address: ctx.pool, abi: poolAbi, functionName: 'buyTickets', args: [count], value },
      `${name}.buyTickets`,
    )
    const [purchased] = decode(poolAbi, receipt, 'TicketsPurchased')
    console.log(`[dev] ${name} (${wallet.account.address}) bought ${count} tickets: ids=[${purchased.args.ticketIds.join(',')}]`)
  }

  await increaseTimeAndMine(25 * 3600)
  console.log('[dev] warped +25h so seeded tickets are past ELIGIBILITY_DELAY')
}

// ---------------------------------------------------------------------------
// Step 6: write app/public/dev-deployment.json.
// ---------------------------------------------------------------------------
async function writeDeployment() {
  mkdirSync(path.dirname(DEPLOYMENT_JSON), { recursive: true })
  const chainId = await publicClient.getChainId()
  const currentBlock = await blockNumber()

  const deployment = {
    chainId,
    rpcUrl: RPC_URL,
    pool: ctx.pool,
    module: ctx.module,
    vault: ctx.vault,
    basePaint: ADDR.BASEPAINT,
    basePaintRewards: ADDR.BASEPAINT_REWARDS,
    weth: ADDR.WETH,
    aWeth: ADDR.AWETH,
    aavePool: ADDR.AAVE_POOL,
    ticketPrice: ctx.ticketPrice.toString(),
    seededDays: ctx.seededDays,
    blockNumber: Number(currentBlock),
  }

  writeFileSync(DEPLOYMENT_JSON, JSON.stringify(deployment, null, 2))
  console.log(`[dev] wrote ${DEPLOYMENT_JSON}`)
  return deployment
}

// ---------------------------------------------------------------------------
// Summary + heartbeat.
// ---------------------------------------------------------------------------
function printSummary(deployment) {
  console.log('\n=== Dev fork ready ===')
  console.log(`  chainId:            ${deployment.chainId}`)
  console.log(`  rpcUrl:             ${deployment.rpcUrl}`)
  console.log(`  pool:               ${deployment.pool}`)
  console.log(`  module:             ${deployment.module}`)
  console.log(`  vault:              ${deployment.vault}`)
  console.log(`  ticketPrice:        ${formatEther(BigInt(deployment.ticketPrice))} ETH`)
  console.log(`  seededDays:         [${deployment.seededDays.join(', ')}]`)
  console.log(`  blockNumber:        ${deployment.blockNumber}`)
  console.log('\nNext steps:')
  console.log('  1. In another terminal: cd app && npm run dev')
  console.log('  2. Open the printed localhost URL — the dev harness auto-loads once')
  console.log('     app/public/dev-deployment.json is present (served by Vite from /dev-deployment.json).')
  console.log('  3. This fork stays up until you Ctrl-C this process.')
  console.log('=======================\n')
}

async function heartbeat() {
  try {
    const [liveTicketCount, totalInventory, pendingDrawRaw, livePickCount] = await Promise.all([
      publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'liveTicketCount' }),
      publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'totalInventory' }),
      publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'pendingDraw' }),
      publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'livePickCount' }),
    ])
    const editions = Array.isArray(pendingDrawRaw) ? pendingDrawRaw[2] : pendingDrawRaw.editions
    const pendingLabel = BigInt(editions ?? 0) > 0n ? `pending (${editions} editions)` : 'none'
    const block = await blockNumber()
    console.log(
      `[dev] heartbeat block=${block} liveTickets=${liveTicketCount} vaultInventory=${totalInventory} ` +
      `pendingDraw=${pendingLabel} livePicks=${livePickCount}`,
    )
  } catch (err) {
    console.log(`[dev] heartbeat read failed: ${err?.message ?? err}`)
  }
}

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------
async function main() {
  console.log(`[dev] connecting to anvil fork at ${RPC_URL} ...`)
  const chainId = await publicClient.getChainId()
  console.log(`[dev] chainId=${chainId} blockNumber=${await blockNumber()}`)

  await setup()
  await seedVault()
  await seedTickets()
  const deployment = await writeDeployment()
  printSummary(deployment)

  const timer = setInterval(() => void heartbeat(), 30_000)
  void heartbeat()

  const shutdown = (signal) => {
    console.log(`\n[dev] received ${signal}, shutting down (anvil will be stopped by sim/dev.sh)...`)
    clearInterval(timer)
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((err) => {
  console.error(`\n[dev] fatal: ${err?.message ?? err}`)
  process.exit(1)
})
