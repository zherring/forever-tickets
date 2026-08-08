import type { Address } from 'viem'

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address
export const A_WETH = '0xD4a0e0b9149BCee3C920d2E00b5dE09138fd8bb7' as Address

export const erc20Abi = [
  {
    type: 'function', name: 'balanceOf', stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }],
  },
] as const

// import.meta.env only ships the declared keys in its type (see vite-env.d.ts); the pool-specific
// keys below are still plain Vite env vars at runtime, so read them through an untyped view
// instead of widening that shared declaration.
const env = import.meta.env as unknown as Record<string, string | undefined>

export const poolAddress = (env.VITE_POOL_ADDRESS || ZERO_ADDRESS) as Address
export const moduleV2Address = (env.VITE_MODULE_V2_ADDRESS || ZERO_ADDRESS) as Address
export const poolConfigured = poolAddress !== ZERO_ADDRESS

// Block the pool contract was deployed at. Event scans start here so that inventory/claim
// discovery covers the pool's entire history instead of a bounded recent window — set this to
// the pool's actual creation block once it is deployed. Defaults to 0 (scan from genesis) so a
// missing override never silently narrows the scan.
export const poolDeployBlock = BigInt(env.VITE_POOL_DEPLOY_BLOCK || '0')

export const quoteComponents = [
  { name: 'day', type: 'uint256' },
  { name: 'amountIn', type: 'uint256' },
  { name: 'mintCost', type: 'uint256' },
  { name: 'editions', type: 'uint256' },
  { name: 'availableYield', type: 'uint256' },
  { name: 'amountRemaining', type: 'uint256' },
  { name: 'editionsRemaining', type: 'uint256' },
] as const

export const poolAbi = [
  {
    type: 'function', name: 'buyTickets', stateMutability: 'payable',
    inputs: [{ name: 'count', type: 'uint256' }], outputs: [{ name: 'ticketIds', type: 'uint256[]' }],
  },
  {
    type: 'function', name: 'rageQuit', stateMutability: 'nonpayable',
    inputs: [{ name: 'ticketIds', type: 'uint256[]' }], outputs: [],
  },
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  {
    type: 'function', name: 'withdraw', stateMutability: 'nonpayable',
    inputs: [{ name: 'to', type: 'address' }], outputs: [],
  },
  {
    type: 'function', name: 'claimCanvas', stateMutability: 'nonpayable',
    inputs: [{ name: 'pickId', type: 'uint256' }, { name: 'day', type: 'uint256' }], outputs: [],
  },
  {
    type: 'function', name: 'claimCanvas', stateMutability: 'nonpayable',
    inputs: [
      { name: 'pickId', type: 'uint256' }, { name: 'day', type: 'uint256' }, { name: 'to', type: 'address' },
    ], outputs: [],
  },
  { type: 'function', name: 'resolveDraw', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  {
    type: 'function', name: 'resolveStatus', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'pending', type: 'bool' }, { name: 'ready', type: 'bool' },
      { name: 'expired', type: 'bool' }, { name: 'hasEligible', type: 'bool' },
    ],
  },
  { type: 'function', name: 'ticketPrice', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'maxTickets', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'liveTicketCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'ticketIdsOf', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }], outputs: [{ name: 'ids', type: 'uint256[]' }],
  },
  {
    type: 'function', name: 'pickIdsOf', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }], outputs: [{ name: 'ids', type: 'uint256[]' }],
  },
  {
    type: 'function', name: 'picks', stateMutability: 'view',
    inputs: [{ type: 'uint256' }],
    outputs: [{ name: 'owner', type: 'address' }, { name: 'expiresAt', type: 'uint64' }],
  },
  {
    type: 'function', name: 'pickSpent', stateMutability: 'view',
    inputs: [{ type: 'uint256' }], outputs: [{ type: 'bool' }],
  },
  {
    type: 'function', name: 'claimablePrincipal', stateMutability: 'view',
    inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function', name: 'inventory', stateMutability: 'view',
    inputs: [{ name: 'day', type: 'uint256' }], outputs: [{ type: 'uint256' }],
  },
  { type: 'function', name: 'totalInventory', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'livePickCount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'pendingDraw', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'createdAt', type: 'uint64' }, { name: 'revealBlock', type: 'uint64' },
      { name: 'editions', type: 'uint32' }, { name: 'reArms', type: 'uint16' },
    ],
  },
  { type: 'function', name: 'latestPickExpiry', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'experimentEnded', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'endedAt', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'availableEscrowYield', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'isSolvent', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  {
    type: 'event', name: 'ArtBanked', inputs: [
      { name: 'day', type: 'uint256', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'dayInventory', type: 'uint256', indexed: false },
      { name: 'totalInventory', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'ArtDonated', inputs: [
      { name: 'day', type: 'uint256', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'totalInventory', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'CanvasClaimed', inputs: [
      { name: 'owner', type: 'address', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'pickId', type: 'uint256', indexed: true },
      { name: 'day', type: 'uint256', indexed: false },
    ],
  },
  // ---- draw-lifecycle + ticket events, verified against src/ForeverTicketPool.sol ----
  {
    type: 'event', name: 'TicketsPurchased', inputs: [
      { name: 'buyer', type: 'address', indexed: true },
      { name: 'count', type: 'uint256', indexed: false },
      { name: 'principalPerTicket', type: 'uint128', indexed: false },
      { name: 'ticketIds', type: 'uint256[]', indexed: false },
    ],
  },
  {
    type: 'event', name: 'TicketsRageQuit', inputs: [
      { name: 'owner', type: 'address', indexed: true },
      { name: 'count', type: 'uint256', indexed: false },
      { name: 'principal', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'PendingDrawCreated', inputs: [
      { name: 'day', type: 'uint256', indexed: true },
      { name: 'editions', type: 'uint256', indexed: false },
      { name: 'revealBlock', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'DrawReArmed', inputs: [
      { name: 'newRevealBlock', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'DrawSkipped', inputs: [
      { name: 'editions', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event', name: 'DrawResolved', inputs: [
      { name: 'editions', type: 'uint256', indexed: false },
      { name: 'eligibleTickets', type: 'uint256', indexed: false },
      { name: 'seedHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event', name: 'PickWon', inputs: [
      { name: 'pickId', type: 'uint256', indexed: true },
      { name: 'ticketId', type: 'uint256', indexed: true },
      { name: 'owner', type: 'address', indexed: true },
      { name: 'expiresAt', type: 'uint256', indexed: false },
    ],
  },
] as const

export const moduleV2Abi = [
  {
    type: 'function', name: 'quoteCollection', stateMutability: 'view', inputs: [],
    outputs: [{ type: 'tuple', components: quoteComponents }],
  },
  {
    type: 'function', name: 'collectBasePaints', stateMutability: 'nonpayable', inputs: [],
    outputs: [{ type: 'tuple', components: quoteComponents }],
  },
  { type: 'function', name: 'availableYield', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function', name: 'yieldBreakdown', stateMutability: 'view', inputs: [],
    outputs: [
      { name: 'organicYield', type: 'uint256' }, { name: 'testYield', type: 'uint256' },
      { name: 'escrowYield', type: 'uint256' }, { name: 'totalAvailable', type: 'uint256' },
    ],
  },
  { type: 'function', name: 'collectionPaused', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  {
    type: 'function', name: 'spentLast24Hours', stateMutability: 'view', inputs: [],
    outputs: [{ name: 'amount', type: 'uint256' }, { name: 'editions', type: 'uint256' }],
  },
  { type: 'function', name: 'principalFloor', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const
