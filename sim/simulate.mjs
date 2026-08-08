// Anvil fork simulation driver for the v2 lottery pool (ForeverTicketPool + YieldCollectorModuleV2).
//
// Runs the real, compiled contracts against a local Anvil fork of Base mainnet, deploys them
// via a MockSmartVault stand-in (see sim/README.md for why), and fast-forwards through a
// multi-week lifecycle with organically-mined blocks so blockhash() randomness is real, not
// cheated. See docs/12_LOTTERY_POOL_SPEC.md for the mechanism this validates against real Aave
// v3, WETH, BasePaint and BasePaintRewards contracts.
//
// Usage: BASE_RPC_URL=<rpc> node sim/simulate.mjs   (normally invoked via sim/run.sh)

import { readFileSync, statSync, existsSync, readdirSync } from 'node:fs'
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
  BaseError,
  ContractFunctionRevertedError,
} from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, 'out')
const RPC_URL = 'http://127.0.0.1:8546'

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
// Artifact loading (build first if out/ is missing or stale).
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
    // forge's own build cache is incremental and near-instant when nothing actually changed
    // (which — given source mtimes from a fresh git checkout are frequently newer than an
    // artifact's last real content change — is the common case here), so this check errs
    // towards rebuilding rather than trying to out-guess forge's cache. Output is only surfaced
    // if the build actually fails.
    console.log(`[sim] out/ ${missing ? 'missing' : 'possibly stale'} — running forge build...`)
    try {
      execSync('forge build', { cwd: ROOT, stdio: 'pipe' })
      console.log('[sim] forge build ok')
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
const basePaintRewardsAbi = loadArtifact('ExternalInterfaces.sol/IBasePaintRewards.json').abi

// BasePaint is a real ERC1155 on mainnet; our IBasePaint interface only declares what the pool
// needs, so hand-add the ERC1155 approval call the vault makes directly for donations, plus
// `paint` (see the "compressed time vs. real canvases" note near ADVANCE_ONE_DAY below).
const erc1155Extra = [
  {
    type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable',
    inputs: [{ name: 'operator', type: 'address' }, { name: 'approved', type: 'bool' }], outputs: [],
  },
  {
    type: 'function', name: 'isApprovedForAll', stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }, { name: 'operator', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function', name: 'paint', stateMutability: 'nonpayable',
    inputs: [{ name: 'day', type: 'uint256' }, { name: 'tokenId', type: 'uint256' }, { name: 'pixels', type: 'bytes' }],
    outputs: [],
  },
]
const basePaintAbi = [...basePaintCore, ...erc1155Extra]

// A real BasePaint Brush (ERC721) token + its current real-mainnet owner, read directly off the
// fork. See the note above ADVANCE_ONE_DAY: minting a brush requires an off-chain EIP-712
// signature we don't have, so instead we impersonate an address that already legitimately owns
// one on real Base mainnet (as of the fork block) to paint the minimum stroke BasePaint requires
// before an edition can be minted.
const BRUSH = '0xD68fe5b53e7E1AbeB5A4d0A6660667791f39263a'
const BRUSH_TOKEN_ID = 1n
const BRUSH_OWNER = '0x1E79b045Dc29eAe9fdc69673c9DCd7C53E5E159D'
const brushAbi = [
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'strengths', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'uint256' }] },
]

const poolAbi = poolArtifact.abi
const moduleAbi = moduleArtifact.abi
const vaultAbi = vaultArtifact.abi
const erc20BalanceOfAbi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
]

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
// --- Compressed time vs. real canvases -------------------------------------------------------
// BasePaint.mint() (called internally by BasePaintRewards.mintLatest, which the module uses)
// requires `canvases[day].totalContributions > 0` — a real painter must have painted at least
// one stroke on that day, or the real contract reverts "Empty canvas". On real Base mainnet this
// is always true by the time a keeper collects "yesterday", because real people paint throughout
// the day. In THIS compressed-time sim, warping the fork's clock forward manufactures brand new
// "days" that no real painter has ever touched (they are, from the fork's perspective, in the
// future), so every synthetic day is genuinely empty unless we paint it ourselves first.
//
// BasePaint's paint() requires owning a BasePaint Brush (ERC721), and minting a brush requires an
// off-chain EIP-712 signature we don't have. Rather than fake contract logic, we impersonate an
// address that already, legitimately, owns a real brush on mainnet as of the fork block (see
// BRUSH_OWNER above) and use it to paint one minimal stroke on the currently-open day immediately
// before advancing the clock — exercising the exact real paint()/mint() path, just with a
// borrowed real signer instead of our own.
//
// `advanceOneDay()` paints the current day, then warps exactly one epoch (24h = BasePaint's
// epochDuration = the pool's ELIGIBILITY_DELAY) so both invariants land on the same boundary:
// BasePaint's today() advances by exactly one (its day math is an exact floor-division, so a
// full-epoch warp always advances it by exactly 1, regardless of phase), and any ticket bought
// immediately before the warp becomes eligible at exactly the `<=` boundary.
async function advanceOneDay() {
  const today = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'today' })
  await write(
    ctx.painterWallet,
    { address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'paint', args: [today, BRUSH_TOKEN_ID, '0x000000'] },
    'paint(seed stroke)',
  )
  await increaseTimeAndMine(86400)
  return today
}

async function mineBlocks(n) {
  const count = typeof n === 'bigint' ? n : BigInt(n)
  if (count <= 0n) return
  await rpc('anvil_mine', [`0x${count.toString(16)}`])
}
async function blockNumber() {
  return publicClient.getBlockNumber()
}

// ---------------------------------------------------------------------------
// Tx / read helpers.
// ---------------------------------------------------------------------------
// eth_estimateGas is taken against the current block; by the time the tx actually lands a few
// seconds/blocks later, Aave's per-block interest-index accrual can nudge the real execution path
// (extra cold SSTOREs) just enough to run out of gas inside Aave's reentrancy sentry. A generous
// fixed gas limit sidesteps that estimation/execution skew instead of chasing it per call site.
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

async function gasCost(receipt) {
  return receipt.gasUsed * receipt.effectiveGasPrice
}

/// Simulates a call expecting a specific custom-error revert; throws if it succeeds or reverts
/// with a different error.
async function expectRevert(params, expectedErrorName) {
  try {
    await publicClient.simulateContract(params)
  } catch (err) {
    if (err instanceof BaseError) {
      const revertError = err.walk((e) => e instanceof ContractFunctionRevertedError)
      if (revertError instanceof ContractFunctionRevertedError) {
        const name = revertError.data?.errorName ?? revertError.reason ?? 'unknown'
        if (name === expectedErrorName) return name
        throw new Error(`expected revert ${expectedErrorName}, got ${name}`)
      }
    }
    throw new Error(`expected revert ${expectedErrorName}, got non-revert error: ${err.message ?? err}`)
  }
  throw new Error(`expected revert ${expectedErrorName}, but the call would have succeeded`)
}

// ---------------------------------------------------------------------------
// Shared simulation state.
// ---------------------------------------------------------------------------
const ctx = {
  vault: undefined,
  pool: undefined,
  module: undefined,
  vaultWallet: undefined,
  keeper: undefined,
  deployer: undefined,
  actors: {}, // name -> { wallet, tickets: Set<bigint>, funded: bigint }
  ticketPrice: undefined,
  revealDelay: undefined,
  pickWindow: undefined,
  aaveTolerance: undefined,
  hardMaxAmount: undefined,
  hardMaxEditions: undefined,
  bankedDays: new Set(),
  allPicks: [], // { pickId, ticketId, owner, expiresAt, day, drawLabel, claimed }
  totalEditionsMinted: 0n,
  totalPicksWon: 0n,
  totalReArms: 0n,
}

function ownerWallet(address) {
  for (const actor of Object.values(ctx.actors)) {
    if (actor.wallet.account.address.toLowerCase() === address.toLowerCase()) return actor.wallet
  }
  throw new Error(`no known wallet for ${address}`)
}

// ---------------------------------------------------------------------------
// Step (a): deploy + runbook config.
// ---------------------------------------------------------------------------
async function stepA() {
  const deployer = freshWallet()
  await setBalance(deployer.account.address, 5)
  ctx.deployer = deployer

  const vault = await deploy(deployer, vaultArtifact, [], 'MockSmartVault')
  await setBalance(vault, 10)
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

  const keeper = freshWallet()
  await setBalance(keeper.account.address, 5)
  ctx.keeper = keeper

  // Real-mainnet BasePaint Brush holder, impersonated so we can seed a stroke on each new
  // synthetic day before minting it (see ADVANCE_ONE_DAY note below).
  await impersonate(BRUSH_OWNER)
  await setBalance(BRUSH_OWNER, 5)
  ctx.painterWallet = impersonatedWallet(BRUSH_OWNER)
  const brushOwnerCheck = await publicClient.readContract({ address: BRUSH, abi: brushAbi, functionName: 'ownerOf', args: [BRUSH_TOKEN_ID] })
  if (brushOwnerCheck.toLowerCase() !== BRUSH_OWNER.toLowerCase()) {
    throw new Error(`brush #${BRUSH_TOKEN_ID} owner ${brushOwnerCheck} != expected ${BRUSH_OWNER}`)
  }

  await write(vaultWallet, { address: pool, abi: poolAbi, functionName: 'authorizeModule', args: [module] }, 'authorizeModule')
  await write(
    vaultWallet,
    { address: pool, abi: poolAbi, functionName: 'fundRoundingReserve', value: 1_000_000_000n },
    'fundRoundingReserve',
  )
  await write(vaultWallet, { address: vault, abi: vaultAbi, functionName: 'enableModule', args: [module] }, 'enableModule')

  const enabled = await publicClient.readContract({
    address: vault, abi: vaultAbi, functionName: 'isModuleEnabled', args: [module],
  })
  if (!enabled) throw new Error('vault.isModuleEnabled(module) is false after enableModule')

  ctx.hardMaxAmount = await publicClient.readContract({ address: module, abi: moduleAbi, functionName: 'HARD_MAX_AMOUNT' })
  ctx.hardMaxEditions = await publicClient.readContract({ address: module, abi: moduleAbi, functionName: 'HARD_MAX_EDITIONS' })
  await write(
    vaultWallet,
    { address: module, abi: moduleAbi, functionName: 'setOperationalLimits', args: [ctx.hardMaxAmount, ctx.hardMaxEditions] },
    'setOperationalLimits',
  )
  await write(vaultWallet, { address: module, abi: moduleAbi, functionName: 'unpauseCollection' }, 'unpauseCollection')

  ctx.revealDelay = await publicClient.readContract({ address: pool, abi: poolAbi, functionName: 'REVEAL_DELAY' })
  ctx.pickWindow = await publicClient.readContract({ address: pool, abi: poolAbi, functionName: 'PICK_WINDOW' })
  ctx.aaveTolerance = await publicClient.readContract({
    address: pool, abi: poolAbi, functionName: 'AAVE_RECEIPT_ROUNDING_TOLERANCE',
  })

  return {
    detail:
      `pool=${pool} module=${module} vault=${vault} moduleEnabled=${enabled} ` +
      `REVEAL_DELAY=${ctx.revealDelay} maxAmount=${formatEther(ctx.hardMaxAmount)}ETH maxEditions=${ctx.hardMaxEditions}`,
  }
}

// ---------------------------------------------------------------------------
// Step (b): real-Aave receipt check.
// ---------------------------------------------------------------------------
async function stepB() {
  const price = 2_600_000_000_000_000n // 0.0026 ether
  const maxTickets = 100n
  await write(
    ctx.vaultWallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'setTicketConfig', args: [price, maxTickets] },
    'setTicketConfig',
  )
  ctx.ticketPrice = price

  const plan = [['actorA', 5n], ['actorB', 3n], ['actorC', 2n]]
  const rows = []
  for (const [name, count] of plan) {
    const wallet = freshWallet()
    await setBalance(wallet.account.address, 1)
    ctx.actors[name] = { wallet, tickets: new Set(), funded: parseEther('1') }

    const value = price * count
    const receipt = await write(
      wallet,
      { address: ctx.pool, abi: poolAbi, functionName: 'buyTickets', args: [count], value },
      `${name}.buyTickets`,
    )
    const [purchased] = decode(poolAbi, receipt, 'TicketsPurchased')
    const { principalPerTicket, ticketIds } = purchased.args
    for (const id of ticketIds) ctx.actors[name].tickets.add(id)

    const diff = principalPerTicket > price ? principalPerTicket - price : price - principalPerTicket
    if (diff > ctx.aaveTolerance) {
      throw new Error(`${name} principalPerTicket ${principalPerTicket} off from price ${price} by ${diff} wei (tolerance ${ctx.aaveTolerance})`)
    }
    rows.push(`${name}:${count}@${principalPerTicket}wei(Δ${diff})`)
  }

  const totalTicketPrincipal = await publicClient.readContract({
    address: ctx.pool, abi: poolAbi, functionName: 'totalTicketPrincipal',
  })
  const aWethBalance = await publicClient.readContract({
    address: ADDR.AWETH, abi: erc20BalanceOfAbi, functionName: 'balanceOf', args: [ctx.pool],
  })
  if (aWethBalance < totalTicketPrincipal) {
    throw new Error(`pool aWETH balance ${aWethBalance} < totalTicketPrincipal ${totalTicketPrincipal}`)
  }

  return { detail: `${rows.join(', ')}; aWETH(pool)=${aWethBalance} >= totalTicketPrincipal=${totalTicketPrincipal}` }
}

// ---------------------------------------------------------------------------
// Step (c): yield injection + first collect.
// ---------------------------------------------------------------------------
async function depositTestYield(ethAmount) {
  return write(
    ctx.vaultWallet,
    { address: ctx.module, abi: moduleAbi, functionName: 'depositTestYieldETH', value: parseEther(String(ethAmount)) },
    'depositTestYieldETH',
  )
}

async function collectOnce(label) {
  const quote = await publicClient.readContract({ address: ctx.module, abi: moduleAbi, functionName: 'quoteCollection' })
  if (quote.editions === 0n) throw new Error(`${label}: quoteCollection returned 0 editions (availableYield=${quote.availableYield}, amountRemaining=${quote.amountRemaining}, editionsRemaining=${quote.editionsRemaining})`)

  const receipt = await write(
    ctx.keeper,
    { address: ctx.module, abi: moduleAbi, functionName: 'collectBasePaints' },
    `${label}.collectBasePaints`,
  )
  const [collected] = decode(moduleAbi, receipt, 'BasePaintsCollected')
  const { day, editions, wethSpent } = collected.args
  ctx.bankedDays.add(day)
  ctx.totalEditionsMinted += editions
  return { day, editions, wethSpent, receipt }
}

async function stepC() {
  await depositTestYield(0.02)
  await advanceOneDay()

  const { day, editions, wethSpent } = await collectOnce('c')

  const poolBasePaintBalance = await publicClient.readContract({
    address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [ctx.pool, day],
  })
  if (poolBasePaintBalance !== editions) {
    throw new Error(`pool BasePaint balanceOf(pool, ${day}) = ${poolBasePaintBalance}, expected ${editions}`)
  }

  const [, , pendingEditionsRaw] = await publicClient.readContract({
    address: ctx.pool, abi: poolAbi, functionName: 'pendingDraw',
  })
  // pendingDraw.editions is a solidity uint32; viem decodes sub-uint256 struct fields as `number`
  // rather than `bigint`, so normalize before comparing against the uint256 event value.
  const pendingEditions = BigInt(pendingEditionsRaw)
  if (pendingEditions !== editions) {
    throw new Error(`pendingDraw.editions = ${pendingEditions}, expected ${editions}`)
  }

  ctx.dayC = day
  return { detail: `day=${day} editions=${editions} wethSpent=${wethSpent} poolERC1155Balance=${poolBasePaintBalance} pendingDraw.editions=${pendingEditions}` }
}

// ---------------------------------------------------------------------------
// Step (d): organic randomness resolve.
// ---------------------------------------------------------------------------
async function resolveOnce(label) {
  await mineBlocks(ctx.revealDelay + 1n)
  const receipt = await write(ctx.keeper, { address: ctx.pool, abi: poolAbi, functionName: 'resolveDraw' }, `${label}.resolveDraw`)
  const wins = decode(poolAbi, receipt, 'PickWon')
  const reArmed = decode(poolAbi, receipt, 'DrawReArmed')
  const skipped = decode(poolAbi, receipt, 'DrawSkipped')
  return { receipt, wins, reArmed, skipped }
}

async function stepD() {
  const livePickCountBefore = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'livePickCount' })

  const { wins } = await resolveOnce('d')
  if (wins.length === 0) throw new Error('resolveDraw produced no PickWon events')

  const eligibleOwners = new Set(
    [ctx.actors.actorA, ctx.actors.actorB, ctx.actors.actorC].map((a) => a.wallet.account.address.toLowerCase()),
  )
  for (const w of wins) {
    const owner = w.args.owner.toLowerCase()
    if (!eligibleOwners.has(owner)) throw new Error(`PickWon owner ${owner} is not among eligible actors`)
    ctx.allPicks.push({
      pickId: w.args.pickId, ticketId: w.args.ticketId, owner: w.args.owner,
      expiresAt: w.args.expiresAt, day: ctx.dayC, drawLabel: 'd', claimed: false,
    })
  }
  ctx.totalPicksWon += BigInt(wins.length)

  const livePickCountAfter = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'livePickCount' })
  const delta = livePickCountAfter - livePickCountBefore
  if (delta !== BigInt(wins.length)) throw new Error(`livePickCount delta ${delta} != PickWon count ${wins.length}`)

  const winners = wins.map((w) => `#${w.args.pickId}->${w.args.owner.slice(0, 8)}`).join(', ')
  return { detail: `${wins.length} PickWon [${winners}], livePickCount +${delta}` }
}

// ---------------------------------------------------------------------------
// Step (e): re-arm path.
// ---------------------------------------------------------------------------
async function stepE() {
  await advanceOneDay()
  await depositTestYield(0.02)
  const { day, editions } = await collectOnce('e')
  ctx.dayE = day

  await mineBlocks(300n)
  const first = await write(ctx.keeper, { address: ctx.pool, abi: poolAbi, functionName: 'resolveDraw' }, 'e.resolveDraw#1')
  const reArmed = decode(poolAbi, first, 'DrawReArmed')
  const earlyWins = decode(poolAbi, first, 'PickWon')
  if (reArmed.length !== 1) throw new Error(`expected exactly one DrawReArmed after 300 blocks, got ${reArmed.length}`)
  if (earlyWins.length !== 0) throw new Error(`expected no PickWon on the re-arming call, got ${earlyWins.length}`)
  ctx.totalReArms += 1n

  const { wins } = await resolveOnce('e')
  if (wins.length !== Number(editions)) throw new Error(`resolved ${wins.length} PickWon, expected ${editions}`)
  ctx.totalPicksWon += BigInt(wins.length)
  for (const w of wins) {
    ctx.allPicks.push({
      pickId: w.args.pickId, ticketId: w.args.ticketId, owner: w.args.owner,
      expiresAt: w.args.expiresAt, day, drawLabel: 'e', claimed: false,
    })
  }

  return { detail: `day=${day} editions=${editions}; re-armed to newRevealBlock=${reArmed[0].args.newRevealBlock} after 300 blocks; then resolved with ${wins.length} PickWon` }
}

// ---------------------------------------------------------------------------
// Step (f): backlog redeem.
// ---------------------------------------------------------------------------
async function stepF() {
  const pick = ctx.allPicks.find((p) => !p.claimed && p.drawLabel === 'd')
  if (!pick) throw new Error('no unclaimed pick from draw (d) to redeem')

  const wallet = ownerWallet(pick.owner)
  const inventoryBefore = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'inventory', args: [ctx.dayC] })
  const balanceBefore = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [pick.owner, ctx.dayC] })

  await write(
    wallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'claimCanvas', args: [pick.pickId, ctx.dayC] },
    'claimCanvas',
  )
  pick.claimed = true

  const inventoryAfter = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'inventory', args: [ctx.dayC] })
  const balanceAfter = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [pick.owner, ctx.dayC] })

  if (balanceAfter - balanceBefore !== 1n) throw new Error(`winner BasePaint balance delta ${balanceAfter - balanceBefore} != 1`)
  if (inventoryBefore - inventoryAfter !== 1n) throw new Error(`inventory[${ctx.dayC}] delta ${inventoryBefore - inventoryAfter} != 1`)

  return { detail: `pick #${pick.pickId} (owner ${pick.owner.slice(0, 8)}) claimed day ${ctx.dayC}; inventory ${inventoryBefore}->${inventoryAfter}; wallet balance +1` }
}

// ---------------------------------------------------------------------------
// Step (g): eligibility guard.
// ---------------------------------------------------------------------------
async function stepG() {
  await advanceOneDay()

  const wallet = freshWallet()
  await setBalance(wallet.account.address, 1)
  ctx.actors.actorD = { wallet, tickets: new Set(), funded: parseEther('1') }

  const receipt = await write(
    wallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'buyTickets', args: [1n], value: ctx.ticketPrice },
    'actorD.buyTickets',
  )
  const [purchased] = decode(poolAbi, receipt, 'TicketsPurchased')
  for (const id of purchased.args.ticketIds) ctx.actors.actorD.tickets.add(id)

  await depositTestYield(0.02)
  const { day, editions } = await collectOnce('g')
  ctx.dayG = day

  const { wins } = await resolveOnce('g')
  if (wins.length !== Number(editions)) throw new Error(`resolved ${wins.length} PickWon, expected ${editions}`)
  ctx.totalPicksWon += BigInt(wins.length)

  const actorD = wallet.account.address.toLowerCase()
  for (const w of wins) {
    if (w.args.owner.toLowerCase() === actorD) {
      throw new Error(`fresh ticket (actorD, purchased this round) illegally won pick #${w.args.pickId}`)
    }
    ctx.allPicks.push({
      pickId: w.args.pickId, ticketId: w.args.ticketId, owner: w.args.owner,
      expiresAt: w.args.expiresAt, day, drawLabel: 'g', claimed: false,
    })
  }

  console.log('SKIP g-drawSkipped: optional DrawSkipped sub-case (all eligible rage-quit before resolve) not attempted — ' +
    'it would require rage-quitting every currently-activated ticket (actorA/B), which are needed live for the ' +
    'compressed-month (k) and shutdown (l) steps later in this same run.')

  return { detail: `actorD bought 1 ticket then day=${day} editions=${editions} resolved with ${wins.length} PickWon, none won by actorD` }
}

// ---------------------------------------------------------------------------
// Step (h): pick expiry.
// ---------------------------------------------------------------------------
async function stepH() {
  const pick = ctx.allPicks.find((p) => !p.claimed)
  if (!pick) throw new Error('no unclaimed live pick available to test expiry on')

  await increaseTimeAndMine(15 * 24 * 3600)

  const wallet = ownerWallet(pick.owner)
  const errorName = await expectRevert(
    {
      address: ctx.pool, abi: poolAbi, functionName: 'claimCanvas',
      args: [pick.pickId, pick.day], account: wallet.account,
    },
    'PickExpired',
  )

  return { detail: `pick #${pick.pickId} (expiresAt=${pick.expiresAt}) claim reverted with ${errorName} after +15d warp` }
}

// ---------------------------------------------------------------------------
// Step (i): rage quit round trip.
// ---------------------------------------------------------------------------
async function stepI() {
  const actor = ctx.actors.actorC
  const ticketIds = [...actor.tickets]
  const balanceBefore = await publicClient.getBalance({ address: actor.wallet.account.address })

  const rageReceipt = await write(
    actor.wallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'rageQuit', args: [ticketIds] },
    'actorC.rageQuit',
  )
  const [rageQuit] = decode(poolAbi, rageReceipt, 'TicketsRageQuit')
  const principal = rageQuit.args.principal
  actor.tickets.clear()

  const withdrawReceipt = await write(
    actor.wallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'withdraw', args: [] },
    'actorC.withdraw',
  )

  const balanceAfter = await publicClient.getBalance({ address: actor.wallet.account.address })
  const gasSpent = (await gasCost(rageReceipt)) + (await gasCost(withdrawReceipt))
  const received = balanceAfter - balanceBefore + gasSpent
  const diff = received > principal ? received - principal : principal - received
  const tolerance = ctx.aaveTolerance + BigInt(ticketIds.length)
  if (diff > tolerance) throw new Error(`rage-quit ETH received ${received} vs principal ${principal}, diff ${diff} > tolerance ${tolerance}`)

  const solvent = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'isSolvent' })
  if (!solvent) throw new Error('pool is not solvent after rage quit + withdraw')

  return { detail: `actorC rage-quit ${ticketIds.length} tickets, principal=${principal}wei, received=${received}wei (Δ${diff}), pool solvent=${solvent}` }
}

// ---------------------------------------------------------------------------
// Step (j): donation.
// ---------------------------------------------------------------------------
async function stepJ() {
  const supportsReceiver = vaultAbi.some((x) => x.type === 'function' && x.name === 'onERC1155Received')
  if (!supportsReceiver) {
    console.log('SKIP j: MockSmartVault does not implement onERC1155Received; skipping donation flow per spec.')
    return { status: 'SKIP', detail: 'MockSmartVault has no onERC1155Received' }
  }

  // Step (h)'s +15 day warp landed us on an unpainted synthetic day; seed and close a fresh one
  // (see the ADVANCE_ONE_DAY note) so BasePaintRewards.mintLatest has a non-empty canvas to mint.
  const day = await advanceOneDay()

  const price = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'openEditionPrice' })
  const count = 2n
  const mintCost = price * count

  const vaultBalanceBefore = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [ctx.vault, day] })

  await write(
    ctx.vaultWallet,
    {
      address: ADDR.BASEPAINT_REWARDS, abi: basePaintRewardsAbi, functionName: 'mintLatest',
      args: [ctx.vault, count, ctx.vault], value: mintCost,
    },
    'vault.mintLatest',
  )

  const vaultBalanceAfter = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [ctx.vault, day] })
  if (vaultBalanceAfter - vaultBalanceBefore !== count) {
    throw new Error(`vault BasePaint balance for day ${day} grew by ${vaultBalanceAfter - vaultBalanceBefore}, expected ${count}`)
  }

  await write(
    ctx.vaultWallet,
    { address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'setApprovalForAll', args: [ctx.pool, true] },
    'vault.setApprovalForAll',
  )

  const livePickCountBefore = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'livePickCount' })
  const inventoryBefore = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'inventory', args: [day] })
  const totalInventoryBefore = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'totalInventory' })

  const donateReceipt = await write(
    ctx.vaultWallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'donateArt', args: [day, count] },
    'donateArt',
  )
  const [donated] = decode(poolAbi, donateReceipt, 'ArtDonated')
  const pendingCreated = decode(poolAbi, donateReceipt, 'PendingDrawCreated')
  if (pendingCreated.length !== 0) throw new Error('donateArt unexpectedly created a PendingDraw')

  const livePickCountAfter = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'livePickCount' })
  const inventoryAfter = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'inventory', args: [day] })
  const totalInventoryAfter = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'totalInventory' })

  if (livePickCountAfter !== livePickCountBefore) throw new Error(`livePickCount changed by donation: ${livePickCountBefore} -> ${livePickCountAfter}`)
  if (inventoryAfter - inventoryBefore !== count) throw new Error(`inventory[${day}] delta ${inventoryAfter - inventoryBefore} != ${count}`)
  if (totalInventoryAfter - totalInventoryBefore !== count) throw new Error(`totalInventory delta != ${count}`)

  ctx.bankedDays.add(day)
  return { detail: `donated ${donated.args.amount} editions of day ${day} (price=${price}wei); inventory ${inventoryBefore}->${inventoryAfter}; livePickCount unchanged at ${livePickCountAfter}` }
}

// ---------------------------------------------------------------------------
// Step (k): compressed month.
// ---------------------------------------------------------------------------
async function stepK() {
  const iterations = 8
  let totalEditions = 0n
  let totalPicks = 0n
  let totalReArmed = 0n
  let totalSkipped = 0n
  const log = []

  for (let i = 0; i < iterations; i++) {
    await advanceOneDay()

    let quote = await publicClient.readContract({ address: ctx.module, abi: moduleAbi, functionName: 'quoteCollection' })
    if (quote.editions === 0n) {
      await depositTestYield(0.02)
      quote = await publicClient.readContract({ address: ctx.module, abi: moduleAbi, functionName: 'quoteCollection' })
    }
    if (quote.editions === 0n) throw new Error(`k[${i}]: still 0 editions after topping up test yield`)

    const { day, editions } = await collectOnce(`k[${i}]`)
    totalEditions += editions

    let { wins, reArmed, skipped } = await resolveOnce(`k[${i}]`)
    while (reArmed.length !== 0 && wins.length === 0) {
      totalReArmed += 1n
      ;({ wins, reArmed, skipped } = await resolveOnce(`k[${i}]-rearm`))
    }

    if (skipped.length !== 0) {
      totalSkipped += 1n
      log.push(`k[${i}]: day=${day} editions=${editions} DrawSkipped`)
    } else {
      if (BigInt(wins.length) !== editions) {
        throw new Error(`k[${i}]: resolved ${wins.length} PickWon, expected ${editions} (recorded editions for this draw)`)
      }
      totalPicks += BigInt(wins.length)
      for (const w of wins) {
        ctx.allPicks.push({
          pickId: w.args.pickId, ticketId: w.args.ticketId, owner: w.args.owner,
          expiresAt: w.args.expiresAt, day, drawLabel: `k${i}`, claimed: false,
        })
      }
      log.push(`k[${i}]: day=${day} editions=${editions} picks=${wins.length}`)
    }
    console.log(`  . ${log[log.length - 1]}`)
  }

  ctx.totalEditionsMinted += totalEditions
  ctx.totalPicksWon += totalPicks
  ctx.totalReArms += totalReArmed

  return {
    detail: `${iterations} days: totalEditions=${totalEditions} totalPicksWon=${totalPicks} totalReArmed=${totalReArmed} totalSkipped=${totalSkipped}`,
  }
}

// ---------------------------------------------------------------------------
// Step (l): shutdown.
// ---------------------------------------------------------------------------
async function stepL() {
  await write(ctx.vaultWallet, { address: ctx.pool, abi: poolAbi, functionName: 'endExperiment' }, 'endExperiment')

  let [pending, ready] = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'resolveStatus' })
  if (pending) {
    if (!ready) {
      const [, revealBlock] = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'pendingDraw' })
      const current = await blockNumber()
      if (revealBlock >= current) await mineBlocks(revealBlock - current + 1n)
    }
    let tries = 0
    while (tries < 5) {
      const receipt = await write(ctx.keeper, { address: ctx.pool, abi: poolAbi, functionName: 'resolveDraw' }, 'l.resolveDraw-late')
      const reArmed = decode(poolAbi, receipt, 'DrawReArmed')
      if (reArmed.length === 0) break
      await mineBlocks(ctx.revealDelay + 1n)
      tries += 1
    }
  }

  const candidateDays = [...ctx.bankedDays]
  const daysWithInventory = []
  for (const day of candidateDays) {
    const amount = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'inventory', args: [day] })
    if (amount > 0n) daysWithInventory.push(day)
  }
  if (daysWithInventory.length === 0) throw new Error('no banked days have leftover inventory to sweep-test against')

  await expectRevert(
    {
      address: ctx.pool, abi: poolAbi, functionName: 'sweepLeftoverArt',
      args: [daysWithInventory], account: ctx.vaultWallet.account,
    },
    'SweepTooEarly',
  )

  const latestPickExpiry = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'latestPickExpiry' })
  const nowBlock = await publicClient.getBlock()
  const gap = latestPickExpiry > nowBlock.timestamp ? latestPickExpiry - nowBlock.timestamp + 1n : 1n
  await increaseTimeAndMine(gap)

  const vaultBalancesBefore = {}
  for (const day of daysWithInventory) {
    vaultBalancesBefore[day] = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [ctx.vault, day] })
  }

  const sweepReceipt = await write(
    ctx.vaultWallet,
    { address: ctx.pool, abi: poolAbi, functionName: 'sweepLeftoverArt', args: [daysWithInventory] },
    'sweepLeftoverArt',
  )
  const swept = decode(poolAbi, sweepReceipt, 'LeftoverArtSwept')
  let sweptTotal = 0n
  for (const s of swept) sweptTotal += s.args.amount

  for (const day of daysWithInventory) {
    const after = await publicClient.readContract({ address: ADDR.BASEPAINT, abi: basePaintAbi, functionName: 'balanceOf', args: [ctx.vault, day] })
    if (after <= vaultBalancesBefore[day]) throw new Error(`vault BasePaint balance for day ${day} did not increase from sweep`)
  }

  // Remaining ticket holders rage-quit + withdraw.
  const remaining = Object.entries(ctx.actors).filter(([, a]) => a.tickets.size > 0)
  for (const [name, actor] of remaining) {
    const ids = [...actor.tickets]
    await write(actor.wallet, { address: ctx.pool, abi: poolAbi, functionName: 'rageQuit', args: [ids] }, `${name}.rageQuit(final)`)
    actor.tickets.clear()
    await write(actor.wallet, { address: ctx.pool, abi: poolAbi, functionName: 'withdraw', args: [] }, `${name}.withdraw(final)`)
  }

  const solvent = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'isSolvent' })
  const totalTicketPrincipal = await publicClient.readContract({ address: ctx.pool, abi: poolAbi, functionName: 'totalTicketPrincipal' })
  if (!solvent) throw new Error('pool not solvent after final teardown')
  if (totalTicketPrincipal !== 0n) throw new Error(`totalTicketPrincipal = ${totalTicketPrincipal}, expected 0`)

  const balanceChecks = []
  for (const [name, actor] of Object.entries(ctx.actors)) {
    const balance = await publicClient.getBalance({ address: actor.wallet.account.address })
    const diff = balance > actor.funded ? balance - actor.funded : actor.funded - balance
    const tolerance = parseEther('0.01')
    if (diff > tolerance) throw new Error(`${name} final balance ${balance} vs funded ${actor.funded}, diff ${diff} > ${tolerance}`)
    balanceChecks.push(`${name}:Δ${formatEther(diff)}ETH`)
  }

  return {
    detail:
      `endExperiment done; SweepTooEarly confirmed pre-warp; swept ${sweptTotal} editions across ${daysWithInventory.length} days ` +
      `after warping to latestPickExpiry; ${remaining.length} actors rage-quit+withdrew; isSolvent=${solvent} totalTicketPrincipal=${totalTicketPrincipal}; ` +
      `balances [${balanceChecks.join(', ')}]`,
  }
}

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------
const summary = []

async function runStep(label, fn) {
  try {
    const result = await fn()
    const status = result.status ?? 'PASS'
    console.log(`${status} ${label}: ${result.detail}`)
    summary.push({ label, status, detail: result.detail })
  } catch (err) {
    const message = err?.shortMessage ?? err?.message ?? String(err)
    console.log(`FAIL ${label}: ${message}`)
    summary.push({ label, status: 'FAIL', detail: message })
    throw err
  }
}

function printSummary() {
  console.log('\n=== Simulation summary ===')
  const width = Math.max(...summary.map((r) => r.label.length), 5)
  for (const row of summary) {
    console.log(`${row.label.padEnd(width)}  ${row.status.padEnd(4)}  ${row.detail}`)
  }
}

async function main() {
  const start = Date.now()
  console.log(`[sim] connecting to anvil fork at ${RPC_URL} ...`)
  const chainId = await publicClient.getChainId()
  console.log(`[sim] chainId=${chainId} blockNumber=${await blockNumber()}`)

  try {
    await runStep('a', stepA)
    await runStep('b', stepB)
    await runStep('c', stepC)
    await runStep('d', stepD)
    await runStep('e', stepE)
    await runStep('f', stepF)
    await runStep('g', stepG)
    await runStep('h', stepH)
    await runStep('i', stepI)
    await runStep('j', stepJ)
    await runStep('k', stepK)
    await runStep('l', stepL)
  } catch (err) {
    printSummary()
    console.error(`\n[sim] aborted: ${err?.message ?? err}`)
    try { await stopImpersonating(ctx.vault) } catch { /* best effort */ }
    console.log(`[sim] wall-clock time: ${((Date.now() - start) / 1000).toFixed(1)}s`)
    process.exit(1)
  }

  try { await stopImpersonating(ctx.vault) } catch { /* best effort */ }
  printSummary()
  const allOk = summary.every((r) => r.status === 'PASS' || r.status === 'SKIP')
  console.log(`\n[sim] wall-clock time: ${((Date.now() - start) / 1000).toFixed(1)}s`)
  process.exit(allOk ? 0 : 1)
}

await main()
