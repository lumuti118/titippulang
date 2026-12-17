# AGENTS.md — for judges and their agents

**What this is:** TitipPulang, a one-click Stellar remittance claim for Indonesian
migrant-worker families. Claimable balance with time predicates + sponsored
reserves + fee-bump. The recipient starts with no account and ends with the money
and exactly 0 XLM. Testnet; `dUSDC` is a labelled demo asset, not real USDC.

## Verify in under five minutes, no wallet

```bash
npm install && npm start     # http://localhost:4173 — click "View a verified run"
npm test                     # 7 unit tests, no network
```

- Instant evidence: `PROOF.md` (8 live testnet transactions, 3 of them ledger
  refusals) and `PROOF.json`. Every hash links to stellar.expert testnet.
- Live evidence: the main button on the page re-runs the whole flow with fresh
  Friendbot accounts. Expect a few minutes of ledger time; verdicts stream in.
  `npm run prove` does the same headlessly, including the expiry leg, and rewrites
  the proof files.
- No environment variables, API keys, logins, or database. `PORT` is optional.
- Money-critical code is one file: `src/stellar.mjs`. Start with
  `remittanceClaimants()`, then `onboardRecipient()` and `claimWithFeeBump()`.
- What is mocked or unfinished is stated in README "What this does not solve"
  (server-side demo keys, cash-out/FX/KYC, relayer economics). AI assistance is
  disclosed in `AI_USAGE.md`.
