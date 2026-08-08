import {
  createPublicClient,
  createWalletClient,
  formatEther,
  formatGwei,
  http,
  isAddress,
  parseEther,
  parseGwei,
  type Address,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'

const quoteComponents = [
  { name: 'day', type: 'uint256' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'mintCost', type: 'uint256' },
  { name: 'editions', type: 'uint256' },
  { name: 'availableYield', type: 'uint256' },
  { name: 'amountRemaining', type: 'uint256' },
  { name: 'editionsRemaining', type: 'uint256' },
] as const

const moduleAbi = [
  {
    type: 'function', name: 'quoteCollection', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'tuple', components: quoteComponents }],
  },
  {
    type: 'function', name: 'collectBasePaints', stateMutability: 'nonpayable', inputs: [],
    outputs: [{ type: 'tuple', components: quoteComponents }],
  },
] as const

const poolAbi = [
  {
    type: 'function', name: 'resolveStatus', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'pending', type: 'bool' }, { name: 'ready', type: 'bool' },
      { name: 'expired', type: 'bool' }, { name: 'hasEligible', type: 'bool' },
    ],
  },
  { type: 'function', name: 'resolveDraw', stateMutability: 'nonpayable', inputs: [], outputs: [] },
] as const

type Quote = {
  day: bigint
  amountIn: bigint
  mintCost: bigint
  editions: bigint
  availableYield: bigint
  amountRemaining: bigint
  editionsRemaining: bigint
}

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const rpcUrl = required('BASE_RPC_URL')
const rawModule = required('MODULE_ADDRESS')
const rawKey = required('KEEPER_PRIVATE_KEY')
if (!isAddress(rawModule)) throw new Error('MODULE_ADDRESS is invalid')
if (rawModule.toLowerCase() === '0x0000000000000000000000000000000000000000') {
  throw new Error('MODULE_ADDRESS cannot be the zero address')
}
if (!/^0x[0-9a-fA-F]{64}$/.test(rawKey)) throw new Error('KEEPER_PRIVATE_KEY must be 32-byte hex')

const moduleAddress = rawModule as Address

// Optional v2 lottery pool draw resolution. Behavior is byte-for-byte today's when unset.
const rawPool = process.env.POOL_ADDRESS
if (rawPool && !isAddress(rawPool)) throw new Error('POOL_ADDRESS is invalid')
const poolAddress = rawPool ? (rawPool as Address) : undefined

const account = privateKeyToAccount(rawKey as `0x${string}`)
const publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) })
const walletClient = createWalletClient({ account, chain: base, transport: http(rpcUrl) })
const pollMs = Number(process.env.KEEPER_POLL_MS || '60000')
if (!Number.isFinite(pollMs) || pollMs < 15_000 || pollMs > 3_600_000) {
  throw new Error('KEEPER_POLL_MS must be between 15000 and 3600000')
}
const minimumBalance = parseEther(process.env.KEEPER_MIN_BALANCE_ETH || '0.0003')
const maximumBalance = parseEther(process.env.KEEPER_MAX_BALANCE_ETH || '0.02')
const runOnce = process.argv.includes('--once')

// Base mainnet chain id. The keeper refuses to operate against any other chain.
const EXPECTED_CHAIN_ID = base.id

// Base L2 gas is typically well under 1 gwei but can spike during congestion; 10 gwei is a
// conservative default ceiling that still lets the keeper operate through normal volatility.
const maxGasPriceGwei = Number(process.env.KEEPER_MAX_GAS_GWEI || '10')
if (!Number.isFinite(maxGasPriceGwei) || maxGasPriceGwei <= 0) {
  throw new Error('KEEPER_MAX_GAS_GWEI must be a positive number')
}
const maxGasPriceWei = parseGwei(maxGasPriceGwei.toString())

function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}) {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields })}\n`)
}

// Strips credentials and path/query segments (where RPC provider API keys usually live) from any
// URL substring, so RPC transport errors can be logged without leaking the endpoint's secret.
function redactUrl(str: string): string {
  return str.replace(/https?:\/\/[^\s'"]+/g, (match) => {
    const schemeEnd = match.indexOf('://') + 3
    const scheme = match.slice(0, schemeEnd)
    let rest = match.slice(schemeEnd)
    const atIndex = rest.lastIndexOf('@')
    if (atIndex !== -1) rest = rest.slice(atIndex + 1)
    const hostEnd = rest.search(/[/?]/)
    const host = hostEnd === -1 ? rest : rest.slice(0, hostEnd)
    return `${scheme}${host}/[redacted]`
  })
}

async function assertChainId(): Promise<void> {
  let chainId: number
  try {
    chainId = await publicClient.getChainId()
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason)
    log('error', 'keeper_chain_id_check_failed', { message: redactUrl(message) })
    process.exit(1)
  }
  if (chainId !== EXPECTED_CHAIN_ID) {
    log('error', 'keeper_chain_id_mismatch', { expected: EXPECTED_CHAIN_ID, actual: chainId })
    process.exit(1)
  }
}

async function gasPriceWithinCeiling(): Promise<boolean> {
  let feeWei: bigint
  try {
    feeWei = (await publicClient.estimateFeesPerGas()).maxFeePerGas
  } catch {
    feeWei = await publicClient.getGasPrice()
  }
  if (feeWei > maxGasPriceWei) {
    log('warn', 'keeper_gas_price_above_ceiling', {
      gasPriceGwei: formatGwei(feeWei),
      ceilingGwei: maxGasPriceGwei.toString(),
    })
    return false
  }
  return true
}

function normalizeQuote(value: unknown): Quote {
  if (Array.isArray(value)) {
    return {
      day: BigInt(value[0]), amountIn: BigInt(value[1]), mintCost: BigInt(value[2]),
      editions: BigInt(value[3]), availableYield: BigInt(value[4]),
      amountRemaining: BigInt(value[5]), editionsRemaining: BigInt(value[6]),
    }
  }
  const quote = value as Quote
  return quote
}

async function tick(): Promise<void> {
  const balance = await publicClient.getBalance({ address: account.address })
  if (balance > maximumBalance) {
    log('error', 'keeper_balance_above_ceiling', {
      keeper: account.address,
      balanceEth: formatEther(balance),
      ceilingEth: formatEther(maximumBalance),
    })
    throw new Error('Keeper is overfunded; remove excess before operating')
  }
  if (balance < minimumBalance) {
    log('warn', 'keeper_balance_low', {
      keeper: account.address,
      balanceEth: formatEther(balance),
      minimumEth: formatEther(minimumBalance),
    })
    return
  }

  const quote = normalizeQuote(await publicClient.readContract({
    address: moduleAddress,
    abi: moduleAbi,
    functionName: 'quoteCollection',
  }))

  if (quote.editions === 0n) {
    log('info', 'no_affordable_editions', {
      day: quote.day.toString(),
      availableYield: quote.availableYield.toString(),
      amountRemaining: quote.amountRemaining.toString(),
      editionsRemaining: quote.editionsRemaining.toString(),
    })
  } else if (await gasPriceWithinCeiling()) {
    const simulation = await publicClient.simulateContract({
      account,
      address: moduleAddress,
      abi: moduleAbi,
      functionName: 'collectBasePaints',
    })
    const hash = await walletClient.writeContract(simulation.request)
    log('info', 'collection_submitted', {
      transactionHash: hash,
      day: quote.day.toString(),
        editions: quote.editions.toString(),
        amountIn: quote.amountIn.toString(),
    })

    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 })
    if (receipt.status !== 'success') throw new Error(`Collection reverted: ${hash}`)
    log('info', 'collection_confirmed', {
      transactionHash: hash,
      blockNumber: receipt.blockNumber.toString(),
      gasUsed: receipt.gasUsed.toString(),
    })
  }

  await maybeResolveDraw()
}

async function maybeResolveDraw(): Promise<void> {
  if (!poolAddress) return

  const status = await publicClient.readContract({
    address: poolAddress,
    abi: poolAbi,
    functionName: 'resolveStatus',
  }) as readonly [boolean, boolean, boolean, boolean]
  const [pending, ready, expired] = status
  // Resolve whenever a draw is ripe, including when no ticket is eligible: that case resolves
  // to a skip, which clears the draw. Gating on hasEligible would latch the draw forever and,
  // because rageQuit is frozen while a draw is pending, freeze every holder's exit.
  if (!(pending && (ready || expired))) return
  if (!(await gasPriceWithinCeiling())) return

  const simulation = await publicClient.simulateContract({
    account,
    address: poolAddress,
    abi: poolAbi,
    functionName: 'resolveDraw',
  })
  const hash = await walletClient.writeContract(simulation.request)
  log('info', 'resolve_submitted', { transactionHash: hash })

  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 })
  if (receipt.status !== 'success') throw new Error(`Resolve reverted: ${hash}`)
  log('info', 'resolve_confirmed', {
    transactionHash: hash,
    blockNumber: receipt.blockNumber.toString(),
    gasUsed: receipt.gasUsed.toString(),
  })
}

async function main() {
  await assertChainId()

  log('info', 'keeper_started', {
    keeper: account.address,
    module: moduleAddress,
    mode: runOnce ? 'once' : 'poll',
    pollMs,
  })

  do {
    try {
      await tick()
    } catch (reason) {
      log('error', 'keeper_tick_failed', {
        message: redactUrl(reason instanceof Error ? reason.message : String(reason)),
      })
      if (runOnce) process.exitCode = 1
    }
    if (runOnce) break
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  } while (true)
}

await main()
