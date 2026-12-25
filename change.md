# PulseRun Client — Soroban rebase

**Prepared 2026-12-25 · v0.3.0**

PulseRun Client was already a TypeScript/Soroban workspace when it was
submitted: it signs transactions with `@stellar/stellar-sdk`, reads state by
simulating Soroban RPC calls, and encodes contract arguments as `ScVal`. The
parts that were not fully Stellar-native were its link to `pulserun-core` and
the payment rail it assumed. `pulserun-core` has since been rebased on Soroban
v0.3.0: the hand-written `MockToken` was deleted, settlement moved to the
Stellar Asset Contract (SAC), and the escrow ABI gained `Resolved`,
`dispute_window_secs`, `resolve_dispute`, `update_dispute_window`, `get_config`
and error codes 15–16. The client still targeted the pre-rebase ABI: it read
`MOCKTOKEN_ID`, referenced the retired test-only token and v0.1.0 contract ids,
did not know the `Resolved` state or the per-job dispute window, and could not
call the admin entrypoints. This rebase closes that gap so both repositories
describe the same contract and the same Stellar deployment.

## Contract ABI alignment (pulserun-core v0.3.0)

Both the CLI client (`packages/cli/src/client/soroban.ts`) and the runner-side
client (`packages/daemon/src/contract.ts`) now mirror the current `PulseEscrow`
ABI:

- `JobStatus` includes `Resolved`; `Settled`, `Refunded` and `Resolved` are
  terminal, matching `JobStatus::is_terminal` in `pulserun-core`.
- `ComputeJob` includes `dispute_window_secs` (exposed as `disputeWindowSecs`),
  captured when the job is created. `payoutReleaseAt` and the daemon's claim
  loop now use this per-job value instead of the global `dispute_window()` view,
  so an admin update to the window cannot change an existing job's release time.
- `ERROR_CODES` includes `15: InvalidShare` and `16: InvalidDisputeWindow`.
- New ABI method names: `resolve_dispute`, `update_dispute_window`,
  `get_config`.
- New client methods: `resolveDispute(jobId, runnerAward)` and
  `updateDisputeWindow(seconds)` (admin-signed), plus `getConfig()` and
  `decodeEscrowConfig` for the `(admin, dispute_window_secs, job_count)` tuple.
- New CLI lifecycle commands: `pulserun resolve <job_id> --award <amount>` and
  `pulserun set-window <seconds>`. `status` and `run --json` now show the job's
  dispute window, and `status` explains a `Resolved` outcome.

## Payment rail and configuration

- `MOCKTOKEN_ID` is removed from `resolvePaymentToken`. The client resolves the
  token from `--token` or `PAYMENT_TOKEN_ID`, matching `pulserun-core`'s
  `docs/deployments/testnet.env`. The retired test-only mock token is no longer
  accepted or documented.
- `.env.example` now documents `PAYMENT_TOKEN_ID` with the current testnet
  values: native XLM SAC
  `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` and `PulseEscrow`
  `CAPNQ4LWFOVVJG76UHGAOUT4RL4OH2LJKQOY36KYU5JQ7SEJ5F4DSI2D`.
- The README, docs site, user guides and developer guide now describe settlement
  in the Stellar Asset Contract (native XLM on testnet, or any SEP-41 token),
  point at `pulserun-core`'s v0.3.0 deployment record, and drop the retired
  token id and v0.1.0 contract id.
- Documentation that said `PulseEscrow` emits no events was corrected: the
  contract now emits typed `contractevent`s on each transition. The daemon still
  polls `job_count` / `get_job`, which needs no external indexer, and the docs
  explain that an event-driven watcher can be added later.
- The lifecycle and state-machine documentation now includes the `Disputed ->
Resolved (resolve_dispute)` path, the per-job dispute window, and the admin
  split rules.

## Tests

- Fixtures in both packages include `disputeWindowSecs` and the new status and
  error codes.
- Added coverage for `Resolved` status decoding and terminality, errors 15–16,
  per-job release time, `resolveDispute`, `updateDisputeWindow`, `getConfig` /
  `decodeEscrowConfig`, the new CLI commands, rejection of non-positive windows,
  and the daemon waiting for the per-job dispute window before claiming.
- `resolvePaymentToken` tests assert that `PAYMENT_TOKEN_ID` is used and the
  retired `MOCKTOKEN_ID` is ignored.

## Verification

All checks pass locally on Node 22 with pnpm:

```text
pnpm lint        # prettier --check . && eslint .  -> clean
pnpm typecheck   # tsc for both packages           -> clean
pnpm build       # tsc build into packages/*/dist  -> clean
pnpm test        # vitest for both packages        -> 193 tests passed
                 #   @pulserun/cli:   94 passed (5 files)
                 #   @pulserun/daemon: 99 passed (8 files)
```

The suites use injected fake RPC servers, so they need no network or Docker.
The client was **not** executed against a live testnet RPC from this
environment; the ABI constants, method names, argument encodings and decoding
were verified by unit tests against the v0.3.0 contract interface, and the
testnet deployment ids were copied from `pulserun-core`'s
`docs/deployments/testnet.md`.
