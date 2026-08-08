# Working Agreement

This repository is a time-boxed hackathon beta and likely to undergo substantial contract rewrites. Keep security and process proportional to the current experiment: preserve funds, explicit authorization, and reversible failure modes, but do not add production-grade ceremony or speculative hardening unless it addresses a concrete beta risk.

Use cost-efficient subagents for bounded routine work when useful, including repository inspection, read-only verification, test execution, log gathering, and mechanical edits. Keep the primary agent's reasoning budget focused on mechanism design, economics, architecture, security tradeoffs, ambiguous product decisions, and authorization of material mainnet actions.

Subagents may prepare or verify mainnet work, but the primary agent must review the result and retain responsibility for any recommendation or transaction that changes on-chain state. Never interpret delegation as authorization to broadcast a transaction.

Prefer shipping a coherent, testable beta over optimizing for hypothetical production requirements. Clearly document deliberately accepted risks so they are decisions rather than accidents.
