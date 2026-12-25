<p align="center">
  <img src="docs/assets/banner.svg" alt="PulseRun Client" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://stellar.org/soroban"><img src="https://img.shields.io/badge/Stellar-Soroban-7D00FF.svg" alt="Stellar Soroban"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6.svg" alt="TypeScript"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node-22-339933.svg" alt="Node 22"></a>
  <a href="../../actions/workflows/ci.yml"><img src="https://github.com/PulseRun-Labs/pulserun-client/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

# PulseRun Client

Developer CLI and runner daemon for [PulseRun](https://pulserun.com), a
pay-per-run compute and CI runner protocol on Stellar. A requester locks a
budget in a Soroban escrow before a job starts; a runner executes the job in an
isolated Docker sandbox, submits a metered execution proof, and the contract
settles for the seconds actually executed while returning the unspent remainder.
No invoices, no trust, no custodians.

This repository is the **application layer** half of PulseRun. The on-chain
escrow and settlement contracts live in
[`pulserun-core`](https://github.com/PulseRun-Labs/pulserun-core); the client is
written against that contract's published ABI.

---

## Contents

- [Why PulseRun](#why-pulserun)
- [Built on Stellar & Soroban](#built-on-stellar--soroban)
- [Maintainers](#maintainers)
- [Live testnet deployment](#live-testnet-deployment)
- [Architecture](#architecture)
- [Job lifecycle](#job-lifecycle)
- [Commands](#commands)
- [Running a daemon](#running-a-daemon)
- [Configuration](#configuration)
- [Authenticated job specs](#authenticated-job-specs)
- [Proof model](#proof-model)
- [Verifying a proof](#verifying-a-proof)
- [Security model](#security-model)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

---

## Why PulseRun

Compute and CI work is metered and bursty, but it is almost always paid for
retroactively. That mismatch has a measurable cost:

- **27% of cloud spend is wasted**, mostly on idle or over-provisioned resources
  ([Flexera, _State of the Cloud 2025_](https://www.flexera.com/)).
- **83% of container cost is associated with idle resources**
  ([Datadog](https://www.datadoghq.com/state-of-cloud-costs/)).

Pay-per-run inverts the payment model so a requester never funds idle capacity
and a runner is funded before starting. The escrow enforces the terms on both
sides:

| Property                            | Mechanism                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| A runner is always funded           | `create_job` transfers the full `max_budget` into the contract before the job is written. |
| A requester can never be overbilled | A proof is bounded by `max_duration_secs` and payout is hard-capped at `max_budget`.      |
| Either side can escalate            | Payout is frozen for `dispute_window_secs`; `dispute_job` halts it pending resolution.    |

## Built on Stellar & Soroban

Stellar and Soroban are load-bearing here, not decorative:

- **The escrow is a Soroban contract.** The budget is custodied by `PulseEscrow`
  deployed to Soroban. Without an on-chain contract VM that can hold and move
  value under program logic, there is no trustless escrow to build.
- **Settlement in Stellar assets via the Stellar Asset Contract (SAC).** Jobs
  settle in any SEP-41 token, including the SAC of a Stellar-issued asset such
  as native XLM, so requesters pay in the asset they already hold.
- **Metered settlement is viable because settlement is cheap and fast.**
  Per-run settlement only makes sense if settling a single run costs little
  relative to the run.
- **`Address::require_auth` gives the contract proof of who agreed.** The CLI and
  daemon sign as the requester and runner; the contract validates each address
  against the stored job before authorizing.
- **Ledger time drives the protocol.** The dispute window and the unclaimed-job
  timeout are both measured against the ledger timestamp, not an operator clock.

## Maintainers

<table align="center">
  <tr>
    <td align="center">
      <strong>Adesh</strong>
      <br />
      <a href="https://github.com/Adesh-tech09">@Adesh-tech09</a>
      <br />
    </td>
  </tr>
</table>

<!-- TODO: replace PLACEHOLDER_TELEGRAM with the maintainer's real handle, and
     add teammates as extra <td> cells if there are more maintainers. -->

## Live testnet deployment

The current **v0.3.0** deployment of `pulserun-core` settles in the native XLM
Stellar Asset Contract. No custom token contract is deployed; the retired
test-only token is not used by this client.

| Item                           | Value                                                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PulseEscrow`                  | [`CAPNQ4LWFOVVJG76UHGAOUT4RL4OH2LJKQOY36KYU5JQ7SEJ5F4DSI2D`](https://stellar.expert/explorer/testnet/contract/CAPNQ4LWFOVVJG76UHGAOUT4RL4OH2LJKQOY36KYU5JQ7SEJ5F4DSI2D) |
| Payment token (native XLM SAC) | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| Admin                          | `GAFRQAM4VZDKUY5TL4PJFFLCAN5E7PPDXP3QCELHHMBP4QZZY54Q7IQP`                                                                                                              |
| Dispute window                 | `60` seconds (shortened for the demo; production default is `86400`)                                                                                                    |

The full deployment record and verified settlement transactions live in
[`pulserun-core`](https://github.com/PulseRun-Labs/pulserun-core/blob/main/docs/deployments/testnet.md).

## Architecture

```text
        create_job (locks max_budget)          submit_proof
┌───────────┐  ───────────────────────►  ┌──────────────┐  ───────────►  ┌────────────┐
│ Requester │                            │ PulseEscrow  │                │   Runner   │
│  (pulserun│  ◄───────────────────────  │ (pulserun-   │  ◄───────────  │ (pulserun- │
│   run)    │            claim_payout    │   core)      │   earnings     │   daemon)  │
└───────────┘                            └──────────────┘                └────────────┘
       │                                        ▲  │                          │
       │ dispute_job / cancel_unclaimed_job     │  ▼                          ▼
       └────────────────────────────────────────┘  ┌───────────────┐   ┌────────────┐
                                                   │ payment_token │   │  sandbox   │
                                                   │ (SEP-41/SAC)  │   └────────────┘
                                                   └───────────────┘
```

The CLI talks only to the contract (`create_job`, `get_job`, `dispute_job`,
`cancel_unclaimed_job`, `claim_payout`). The daemon is the runner: it discovers
its queued jobs by polling the contract, runs each in a sandbox, and calls
`submit_proof` then `claim_payout`.

### Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> Queued: create_job
    Queued --> Completed: submit_proof
    Queued --> Refunded: cancel_unclaimed_job\n(after max_duration_secs)
    Completed --> Settled: claim_payout\n(after dispute window)
    Completed --> Disputed: dispute_job\n(within dispute window)
    Disputed --> Resolved: resolve_dispute\n(admin)
    Settled --> [*]
    Refunded --> [*]
    Resolved --> [*]
```

### Settlement math

```text
duration  = proof.duration_secs                          (validated: 1 ..= max_duration_secs)
earnings  = min(rate_per_second * duration, max_budget)  (runner)
refund    = max_budget - earnings                        (requester)
```

Because `create_job` escrows the whole `max_budget`, settlement is fully
self-contained. Full mechanics:
[`docs/protocol-mechanics.md`](docs/protocol-mechanics.md).

## Repository layout

```text
pulserun-client/
├── packages/
│   ├── cli/             # @pulserun/cli — `pulserun`
│   │   └── src/
│   │       ├── index.ts          # commander entrypoint
│   │       ├── config.ts         # flags + env resolution
│   │       ├── ui.ts             # colour, tables, formatting
│   │       ├── client/soroban.ts # typed PulseEscrow client
│   │       └── commands/         # run, status, claim, dispute, cancel
│   └── daemon/          # @pulserun/daemon — `pulserun-daemon`
│       └── src/
│           ├── index.ts          # poll → execute → prove → claim
│           ├── watcher.ts        # discovery by polling get_job
│           ├── contract.ts       # runner-side ABI access
│           ├── executor.ts       # Docker sandboxing + limits
│           ├── proof.ts          # hashing + metered proof
│           ├── specs.ts          # signed job-spec store + verification
│           ├── verify.ts         # proof re-execution + comparison
│           ├── verify-cli.ts     # `pulserun-verify`
│           └── config.ts         # env config + logging
├── docs/                # documentation site
├── scripts/             # issue generation + repo setup
└── .github/workflows/   # CI: lint, typecheck, build, test
```

## Commands

Submit a job and watch it until the escrow settles:

```bash
pulserun run \
  --runner "$RUNNER_ADDRESS" \
  --token "$PAYMENT_TOKEN_ID" \
  --max-budget 1.5 \
  --rate 0.001 \
  --max-duration 900 \
  --image node@sha256:… \
  --cmd "pnpm test" \
  --spec-out ./jobs.json \
  --key "$PULSERUN_SECRET_KEY" \
  --contract "$PULSEESCROW_ID" \
  --network testnet
```

`run` exits `0` when the job settles and `1` when it is refunded, disputed or
resolved, so it drops straight into a CI pipeline. Add `--no-wait` to return as
soon as the escrow is locked, or `--json` for machine-readable output.

Inspect a job at any time — no signing key required, the read is a simulation:

```bash
pulserun status 42 --contract "$PULSEESCROW_ID"
```

```text
Job #42
  Status        Settled
  Requester     GABCDE…WXYZ12
  Runner        GHIJKL…3456NO
  Payment token CDLZFC…GYSC
  Max budget    1.5 (base units)
  Rate / second 0.001
  Max duration  15m 00s
  Created       2026-01-04T09:12:00.000Z
  Completed     2026-01-04T09:27:30.000Z
  Output hash   0x9f2c…7ab4
  Proof duration 902s
  Exit code     0
```

Lifecycle commands map to the contract's entrypoints:

| Command                   | Contract call           | Who signs |
| ------------------------- | ----------------------- | --------- |
| `pulserun run`            | `create_job`            | requester |
| `pulserun claim <id>`     | `claim_payout`          | anyone    |
| `pulserun dispute <id>`   | `dispute_job`           | requester |
| `pulserun cancel <id>`    | `cancel_unclaimed_job`  | requester |
| `pulserun resolve <id>`   | `resolve_dispute`       | admin     |
| `pulserun set-window <s>` | `update_dispute_window` | admin     |
| `pulserun-verify <id>`    | `get_job` / `get_proof` | none      |

## Running a daemon

```bash
export PULSEESCROW_ID=C...
export PULSERUN_SECRET_KEY=S...        # the runner's key
export PULSERUN_NETWORK=testnet
export PULSERUN_JOB_SPECS_FILE=./jobs.json
export PULSERUN_CPU_LIMIT=2
export PULSERUN_MEMORY_LIMIT_MB=2048

pulserun-daemon            # runs until SIGINT/SIGTERM
pulserun-daemon --once     # one poll cycle, then exit (cron-friendly)
```

## Configuration

Shared:

| Variable                     | Default        | Purpose                                 |
| ---------------------------- | -------------- | --------------------------------------- |
| `PULSEESCROW_ID`             | —              | PulseEscrow contract ID (required)      |
| `PULSERUN_SECRET_KEY`        | —              | Signing key (required for writes)       |
| `PULSERUN_NETWORK`           | `testnet`      | `testnet`/`futurenet`/`mainnet`/`local` |
| `STELLAR_RPC_URL`            | network preset | Soroban RPC endpoint override           |
| `STELLAR_NETWORK_PASSPHRASE` | network preset | Network passphrase override             |
| `PAYMENT_TOKEN_ID`           | —              | Payment token (SEP-41/SAC) for `run`    |

Daemon:

| Variable                       | Default                       | Purpose                                |
| ------------------------------ | ----------------------------- | -------------------------------------- |
| `PULSERUN_JOB_SPECS_FILE`      | `./pulserun-jobs.json`        | Job id → `{ image, command }` map      |
| `PULSERUN_POLL_INTERVAL_MS`    | `5000`                        | Delay between chain polls              |
| `PULSERUN_DOCKER_HOST`         | `unix:///var/run/docker.sock` | Docker endpoint                        |
| `PULSERUN_CPU_LIMIT`           | `1`                           | Sandbox CPU limit, in cores            |
| `PULSERUN_MEMORY_LIMIT_MB`     | `1024`                        | Sandbox memory limit, in MiB           |
| `PULSERUN_PIDS_LIMIT`          | `256`                         | Max processes inside the sandbox       |
| `PULSERUN_ALLOW_NETWORK`       | `false`                       | Give sandboxes network access          |
| `PULSERUN_JOB_TIMEOUT_SECONDS` | `900`                         | Hard wall-clock limit per job          |
| `PULSERUN_MAX_CONCURRENCY`     | `1`                           | Jobs executed in parallel              |
| `PULSERUN_AUTO_CLAIM`          | `true`                        | Claim payouts after the dispute window |
| `PULSERUN_LOG_LEVEL`           | `info`                        | `debug`/`info`/`warn`/`error`          |

Every sandbox is created with `MemorySwap` pinned to `Memory`, `PidsLimit` set,
and `NetworkMode: none` unless `PULSERUN_ALLOW_NETWORK` is enabled.

`pulserun-verify` reads `PULSEESCROW_ID`, `PULSERUN_NETWORK`, `STELLAR_RPC_URL`,
the Docker host and the sandbox limit variables. It never reads a secret key.

## Authenticated job specs

`PulseEscrow.create_job` pins the money and the parties, but not the command
line. Until pulserun-core lands an on-chain metadata hash, the runner reads a
job's image and command from a JSON file keyed by job id — and that file is a
privilege boundary: whoever can write it chooses what a runner executes under
someone else's escrow.

The requester therefore signs the entry with the same key that funded the job,
and the daemon verifies the signature against `job.requester` before pulling an
image:

```json
{
  "42": {
    "image": "node:22-alpine",
    "command": "pnpm test",
    "signer": "GABCDE…WXYZ12",
    "signature": "base64…"
  }
}
```

`pulserun run --image … --cmd … --spec-out ./jobs.json` writes that entry after
`create_job` succeeds. The canonical message is a single line of JSON with a
fixed key order:

```text
{"domain":"pulserun-job-spec","version":1,"jobId":"42","requester":"G…","image":"node:22-alpine","command":"pnpm test"}
```

A spec with no signature, a signature from another address, or one bound to a
different job id is refused: the daemon logs it and leaves the job to be fixed
or to expire. It never invents or executes an unauthenticated command. Signing
removes the local trust assumption while the on-chain command commitment is
still tracked in pulserun-core.

## Proof model

A proof is the SHA-256 digest of the sandbox's combined stdout/stderr, plus the
metered wall-clock duration:

```text
output_hash   = SHA256(stdout + stderr)
exit_code     = container exit code (124 when the sandbox timed out)
duration_secs = ceil(wall-clock ms / 1000), floored at 1
```

Because the digest covers the raw logs, anyone can re-run the same job and
compare hashes without trusting the runner. Timed-out sandboxes are killed and
reported with the conventional exit code `124`.

## Verifying a proof

The third role in the protocol is the verifier: a party that does not trust the
runner. `pulserun-verify` needs Soroban RPC and Docker, but **no signing key**:

```bash
export PULSEESCROW_ID=C...
export PULSERUN_JOB_SPECS_FILE=./jobs.json

pulserun-verify 42
```

It reads `get_job` and `get_proof`, loads the requester-signed spec (or accepts
`--image`/`--cmd` for a manual reproduction), runs the job under the same CPU,
memory, PID and network limits, then compares the digest and exit code:

```text
Job #42 verification
  Spec          node:22-alpine — pnpm test
  Authorized by GABCDE…WXYZ12 (signature checked)
  Expected      sha256:9f2c1a… exit 0
  Reproduced    sha256:9f2c1a… exit 0 (12.4s, 1834 bytes of output)
  Proof time    20s metered by the runner (not compared)
Result: verified — the re-run reproduced the on-chain digest.
```

Exit codes are `0` (reproduced), `1` (different result) and `2` (could not
verify: no proof, bad spec, Docker or RPC failure). A mismatch means the re-run
did not reproduce the digest — clocks, randomness, network access and unpinned
image tags all cause that — so the verdict is "not reproduced", not an
accusation. Pin images by digest for jobs you intend to have verified. Details:
[`docs/verification.md`](docs/verification.md).

## Security model

- **Authorization** — every mutating contract call requires the exact party's
  signature; the contract validates the address against the stored job.
- **Secret keys** are read from `--key` / `PULSERUN_SECRET_KEY` and are never
  written to disk or logged.
- **Jobs run offline by default** with CPU, memory and PID ceilings, and are
  always removed, even when log capture fails.
- **A local failure never submits a wrong proof** — if Docker is down or the spec
  is missing, the daemon leaves the job for a retry or to expire.

This code is **unaudited**. See [`SECURITY.md`](SECURITY.md) to report a
vulnerability privately.

## Development

```bash
pnpm install
pnpm lint        # prettier --check . && eslint .
pnpm typecheck   # tsc --noEmit for every package
pnpm test        # vitest for every package
pnpm build       # tsc build into packages/*/dist

pnpm verify 42 --contract "$PULSEESCROW_ID"      # after building
```

The test suites never touch the network or Docker: Soroban RPC servers, Docker
runtimes, the job spec store and the escrow client are all injected, so hashing,
resource-limit wiring, timeout handling, spec signatures and contract-call
encoding are covered by fast unit tests.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) and the
[developer guide](docs/developer-guide.md).

## Contributing

Contributions are welcome through pull requests. Every change runs the CI gate
(`lint`, `typecheck`, `build`, `test`). Open work is listed in the
[issue backlog](https://github.com/PulseRun-Labs/pulserun-client/issues).

<a href="https://github.com/PulseRun-Labs/pulserun-client/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PulseRun-Labs/pulserun-client" alt="Contributors" />
</a>

## License

[MIT](LICENSE) © 2026 PulseRun Labs
