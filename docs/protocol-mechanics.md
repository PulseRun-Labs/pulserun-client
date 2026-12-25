# Protocol mechanics

Every job is an escrow with a single lifecycle. This page is the state machine
and the settlement math the client relies on. The contract itself lives in
[pulserun-core](https://github.com/PulseRun-Labs/pulserun-core).

## Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Queued: create_job
    Queued --> Completed: submit_proof
    Queued --> Refunded: cancel_unclaimed_job (after max_duration_secs)
    Completed --> Settled: claim_payout (after dispute window)
    Completed --> Disputed: dispute_job (within dispute window)
    Disputed --> Resolved: resolve_dispute (admin)
    Settled --> [*]
    Refunded --> [*]
    Resolved --> [*]
```

| State       | Meaning                                               | Who moves it on                    |
| ----------- | ----------------------------------------------------- | ---------------------------------- |
| `Queued`    | Collateral is locked; the runner has not proved yet.  | starts here                        |
| `Completed` | A proof landed; the dispute window is open.           | `submit_proof` (runner)            |
| `Disputed`  | The requester challenged the proof; payout is frozen. | `dispute_job` (requester)          |
| `Settled`   | Earnings paid to the runner, dust refunded.           | `claim_payout` (anyone)            |
| `Refunded`  | The job was never proved; requester made whole.       | `cancel_unclaimed_job` (requester) |
| `Resolved`  | Admin split the disputed escrow between both sides.   | `resolve_dispute` (admin)          |

`Settled`, `Refunded` and `Resolved` are terminal. `Disputed` is not:
`claim_payout` refuses a disputed job, and the configured admin resolves it
with `resolve_dispute(admin, job_id, runner_award)`. The runner receives
`runner_award` (bounded by `0..=max_budget`) and the requester receives the
remainder. This is a deliberate admin trust assumption documented in
pulserun-core's threat model.

## Settlement math

Amounts are integer base units of the `payment_token` (a SEP-41 token, normally
a Stellar Asset Contract). No floats are involved.

```text
duration  = proof.duration_secs                          (validated: 1 ..= max_duration_secs)
metered   = rate_per_second * duration
earnings  = min(metered, max_budget)                     (paid to the runner)
refund    = max_budget - earnings                        (returned to the requester)
```

Because `create_job` escrows the entire `max_budget`, settlement only ever moves
money already held by the contract:

```text
earnings + refund == max_budget   (always)
```

### Worked example

A requester opens a job with `max_budget = 15_000_000` base units (1.5 of a
7-decimal token) and `rate_per_second = 1_000`. The runner proves
`duration_secs = 600`.

```text
metered   = 1_000 * 600        = 600_000
earnings  = min(600_000, 15_000_000) = 600_000   → runner
refund    = 15_000_000 - 600_000    = 14_400_000 → requester
```

The runner ran inside its budget, so they are paid for exactly the seconds they
executed and the requester gets the rest back.

### Capping

If the same job had `rate_per_second = 100_000` and `duration_secs = 600`, the
metered total would be `60_000_000`, above the ceiling:

```text
earnings = min(60_000_000, 15_000_000) = 15_000_000   (hard-capped)
refund   = 0
```

The requester can never be billed past `max_budget`, and a proof that claims more
than `max_duration_secs` is rejected outright (`DurationExceedsMax`).

## Timing

Two windows are measured against the ledger timestamp:

- **Dispute window** (`dispute_window_secs`): each job captures the window at
  `create_job`; `claim_payout` is blocked until `completed_at +
dispute_window_secs` and `dispute_job` is only valid inside it. The admin can
  change the window for future jobs with `update_dispute_window`, but existing
  jobs keep the window they captured.
- **Unclaimed timeout** (`max_duration_secs`): a still-`Queued` job may be
  cancelled for a full refund once `created_at + max_duration_secs` has passed.

The runner daemon uses `max_duration_secs` to bound a sandbox: the container is
killed at the earlier of the daemon's own ceiling
(`PULSERUN_JOB_TIMEOUT_SECONDS`) and the job's on-chain expiry, and reported with
exit code `124`.

## Authenticated job specs

The contract does not store the job's command line yet. Until pulserun-core adds
an on-chain metadata hash, the runner reads the image and command from a file
keyed by job id — but only when the entry carries a signature from the job's
requester. The canonical message the requester signs is:

```text
{"domain":"pulserun-job-spec","version":1,"jobId":"42","requester":"G…","image":"node:22-alpine","command":"pnpm test"}
```

The signature is Ed25519 over the UTF-8 bytes of that line, stored as `signer`
and `signature` next to `image` and `command`. The daemon checks both the
signature and that `signer == job.requester` before it pulls an image. An
unsigned spec, a signature from another address, or a signature bound to a
different job id is skipped with a log line; the escrow still enforces the
money, and the runner never invents a command.

The escrow still enforces the money; the spec only tells the runner _what to
run_. A requester writes a signed entry with `pulserun run --spec-out`.

## Verification

A proof is checkable by anyone. `pulserun-verify` re-runs the signed spec with
the same sandbox limits and compares:

```text
verified = sha256(reproduced logs) == proof.output_hash
        && reproduced exit code   == proof.exit_code
```

`duration_secs` is billing data and is not compared. Verification is only
meaningful for deterministic workloads with digest-pinned images; a mismatch is
reported as "not reproduced", not as fraud. Full rules, exit codes and the
reproducibility checklist are in [Verifying a proof](verification.md).
