PulseRun Client was already a TypeScript/Soroban workspace at submission: it
signs transactions with `@stellar/stellar-sdk`, reads state through Soroban RPC
simulation, and encodes contract arguments as `ScVal`. What was out of date was
its link to `pulserun-core` and the payment rail it assumed. `pulserun-core` has
since been rebased on Soroban v0.3.0: the hand-written `MockToken` contract was
removed, settlement moved to the Stellar Asset Contract (SAC), and the escrow ABI
gained the `Resolved` status, the per-job `dispute_window_secs` field,
`resolve_dispute`, `update_dispute_window`, `get_config`, and error codes 15–16.
The client still pointed at the old ABI: it read `MOCKTOKEN_ID`, referenced the
retired test-only token and v0.1.0 contract ids, did not know the `Resolved`
state or the per-job dispute window, and could not call the admin entrypoints.
This change closes that gap so both repositories describe the same contract and
the same Stellar deployment.

The main change is ABI alignment in both client packages
(`packages/cli/src/client/soroban.ts` and `packages/daemon/src/contract.ts`).
`JobStatus` now includes `Resolved`, and `Settled`, `Refunded` and `Resolved`
are terminal, matching `pulserun-core`. `ComputeJob` now includes
`dispute_window_secs` (exposed as `disputeWindowSecs`), captured when a job is
created; `payoutReleaseAt` and the daemon's claim loop use this per-job value
instead of the global `dispute_window` view, so an admin update cannot move an
existing job's release time. The error table now maps 15 to `InvalidShare` and
16 to `InvalidDisputeWindow`. The client gained `resolveDispute(jobId,
runnerAward)`, `updateDisputeWindow(seconds)` (both admin-signed), `getConfig()`
and `decodeEscrowConfig`. The CLI gained two commands: `pulserun resolve
<job_id> --award <amount>` and `pulserun set-window <seconds>`. `status` and
`run --json` now show the job's dispute window, and `status` explains a
`Resolved` outcome.

Configuration and documentation were updated to match the new payment rail.
`MOCKTOKEN_ID` is removed from `resolvePaymentToken`; the client resolves the
payment token only from `--token` or `PAYMENT_TOKEN_ID`, as `pulserun-core` now
does. The old test-only token is no longer accepted or documented. `.env.example`
now lists `PAYMENT_TOKEN_ID` with the current testnet values: native XLM SAC
`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` and `PulseEscrow`
`CAPNQ4LWFOVVJG76UHGAOUT4RL4OH2LJKQOY36KYU5JQ7SEJ5F4DSI2D`. The README, docs
site, user guides and developer guide now describe settlement in the Stellar
Asset Contract and point to `pulserun-core`'s v0.3.0 deployment record. The docs
also corrected the claim that `PulseEscrow` emits no events (it now emits typed
events) while explaining that the daemon still polls `job_count` and `get_job`,
and they include the `Disputed -> Resolved` path and the admin split rules.

Tests and fixtures in both packages were updated for `disputeWindowSecs` and the
new statuses and error codes. New tests cover `Resolved` decoding and
terminality, errors 15–16, per-job release time, `resolveDispute`,
`updateDisputeWindow`, `getConfig`/`decodeEscrowConfig`, the new CLI commands,
rejection of non-positive windows, and the daemon waiting for the per-job
dispute window before claiming. Tests also assert that `PAYMENT_TOKEN_ID` is
used and the retired `MOCKTOKEN_ID` is ignored. Locally on Node 22 with pnpm,
`pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test` all pass: 193 tests,
94 in `@pulserun/cli` and 99 in `@pulserun/daemon`. The suites use injected fake
RPC servers and need no network or Docker. The client was not run against a live
testnet RPC from this environment; ABI constants, method names, argument
encodings and decoding were checked by unit tests against the v0.3.0 contract
interface, and the ids came from `pulserun-core`'s `docs/deployments/testnet.md`.

No new deployment is needed in this repository, because `pulserun-client`
contains no on-chain code. It only calls the `PulseEscrow` contract that
`pulserun-core` has already deployed on testnet at v0.3.0. The client packages
are marked `private` and are not published to npm, and CI only runs lint,
typecheck, build and test. If `pulserun-core` later deploys a new contract
address, only the documented ids and `PULSEESCROW_ID`/`PAYMENT_TOKEN_ID` values
need an update.
