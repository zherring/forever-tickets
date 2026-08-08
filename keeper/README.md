# Permissionless keeper

The keeper owns only a deliberately low-balance Base EOA. It has no SmartVault signer role, allowance, module permission, or contract role. It polls `quoteCollection`, simulates, and submits `collectBasePaints` only when at least one edition is affordable.

```sh
cp .env.example .env.local
set -a; source .env.local; set +a
npm run keeper:once
npm run keeper:start
```

The process refuses a zero module address, accepts poll intervals only from 15 seconds to one hour, refuses to operate above `KEEPER_MAX_BALANCE_ETH`, warns below `KEEPER_MIN_BALANCE_ETH`, emits JSON logs, and returns a failure exit code for alerting in `--once` mode. It has no nonce-replacement automation by design for the hackathon cut. Keep the private key in the host secret manager, never in this repository.
