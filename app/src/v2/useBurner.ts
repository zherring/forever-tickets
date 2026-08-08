import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPublicClient, createWalletClient, http, parseEther, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { DEV_RPC_URL, devChain, setBalance } from './devChain'

const STORAGE_KEY = 'basepaint-v2-burner-key-v1'
const FUND_TARGET_WEI = parseEther('10')

function readStoredKey(): `0x${string}` | null {
  if (typeof window === 'undefined') return null
  const existing = window.localStorage.getItem(STORAGE_KEY)
  return existing && existing.startsWith('0x') ? (existing as `0x${string}`) : null
}

function writeStoredKey(key: `0x${string}`): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(STORAGE_KEY, key)
}

/// Generates a fresh burner private key and persists it, wiping whatever key was there before.
/// Exported standalone (not just via the hook's `resetBurner`) so it can be called outside React.
export function resetBurner(): `0x${string}` {
  const fresh = generatePrivateKey()
  writeStoredKey(fresh)
  return fresh
}

function loadOrCreateKey(): `0x${string}` {
  const existing = readStoredKey()
  if (existing) return existing
  return resetBurner()
}

/// Embedded burner wallet for the local dev harness: a locally-held private key (no extension, no
/// confirmation popups) reused across reloads via localStorage, auto-funded against the Anvil
/// fork via anvil_setBalance. Not for anything beyond local development — the key lives in
/// localStorage in plaintext.
export function useBurner() {
  const [key, setKey] = useState<`0x${string}`>(() => loadOrCreateKey())
  const [balance, setBalanceState] = useState<bigint>(0n)

  const account = useMemo(() => privateKeyToAccount(key), [key])

  const publicClient = useMemo(
    () => createPublicClient({ chain: devChain, transport: http(DEV_RPC_URL) }),
    [],
  )

  const walletClient = useMemo(
    () => createWalletClient({ account, chain: devChain, transport: http(DEV_RPC_URL) }),
    [account],
  )

  const refresh = useCallback(async () => {
    try {
      const bal = await publicClient.getBalance({ address: account.address })
      setBalanceState(bal)
      return bal
    } catch {
      return 0n
    }
  }, [publicClient, account.address])

  const ensureFunded = useCallback(async (minWei: bigint = FUND_TARGET_WEI) => {
    const bal = await refresh()
    if (bal < minWei) {
      await setBalance(account.address, FUND_TARGET_WEI)
      await refresh()
    }
  }, [account.address, refresh])

  // Top up automatically on mount / whenever the burner address changes (e.g. after a reset).
  useEffect(() => {
    void ensureFunded()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.address])

  const doReset = useCallback(() => {
    setKey(resetBurner())
  }, [])

  return {
    address: account.address as Address,
    walletClient,
    publicClient,
    balance,
    refresh,
    resetBurner: doReset,
  }
}
