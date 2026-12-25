# Developer guide

## Prerequisites

- **Node.js >= 22.12.0**
- **pnpm 12** (`corepack enable` picks up the pinned version)
- **Docker** — only to exercise the daemon's sandbox executor

## Local setup

```bash
git clone https://github.com/PulseRun-Labs/pulserun-client
cd pulserun-client
pnpm install
pnpm build
pnpm test
```

The full gate, in the order CI runs it:

```bash
pnpm lint        # prettier --check . && eslint .
pnpm typecheck   # tsc --noEmit for every package
pnpm build       # tsc build into packages/*/dist
pnpm test        # vitest for every package
```

## Environment

| Variable                     | Where       | Example / source                                                 |
| ---------------------------- | ----------- | ---------------------------------------------------------------- |
| `PULSEESCROW_ID`             | cli, daemon | `PulseEscrow` contract id from pulserun-core's deployment record |
| `PULSERUN_SECRET_KEY`        | cli, daemon | the requester's, runner's or admin's `S...` seed                 |
| `PULSERUN_NETWORK`           | cli, daemon | `testnet` (default) / `futurenet` / `mainnet` / `local`          |
| `STELLAR_RPC_URL`            | cli, daemon | `https://soroban-testnet.stellar.org`                            |
| `STELLAR_NETWORK_PASSPHRASE` | cli, daemon | `Test SDF Network ; September 2015`                              |
| `PAYMENT_TOKEN_ID`           | cli         | payment token (SEP-41/SAC) for `run`                             |
| `PULSERUN_JOB_SPECS_FILE`    | daemon      | job id → `{ image, command }` map                                |

Contract ids are read from pulserun-core's
[testnet deployment record](https://github.com/PulseRun-Labs/pulserun-core/blob/main/docs/deployments/testnet.md)
(v0.3.0: `PulseEscrow` `CAPNQ4…SI2D`, native XLM SAC `CDLZFC…GYSC`) — never
guessed.

Copy `.env.example` to `.env` for local runs. `.env` is gitignored.

## Verifying a proof locally

`pulserun-verify` is a second binary from `@pulserun/daemon`. It needs no secret
key, only RPC and Docker:

```bash
pnpm build
pnpm verify 42 --contract "$PULSEESCROW_ID"
```

It reads `get_job` and `get_proof`, resolves the job's image/command from the
spec file (verifying the requester's signature) or from `--image`/`--cmd`, then
re-runs the job under the daemon's sandbox limits and compares the SHA-256
digest and exit code. Exit codes: `0` reproduced, `1` not reproduced, `2` could
not verify. See [Verifying a proof](verification.md) for the rules and the
reproducibility checklist.

## Using the CLI programmatically

Both commands and the client are exported, so the CLI is embeddable and testable.

```ts
import { PulseRunClient, parseTokenAmount } from '@pulserun/cli/client/soroban';

const client = PulseRunClient.fromSecretKey(process.env.PULSERUN_SECRET_KEY!, {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  contractId: process.env.PULSEESCROW_ID!,
});

const { jobId } = await client.createJob({
  runner: RUNNER_ADDRESS,
  paymentToken: process.env.PAYMENT_TOKEN_ID!,
  maxBudget: parseTokenAmount('1.5', 7),
  ratePerSecond: parseTokenAmount('0.001', 7),
  maxDurationSecs: 900,
});

const job = await client.waitForJob(jobId, { onPoll: (j) => console.log(j.status) });
```

Reads are simulated and need no key:

```ts
const job = await client.getJob(42n);
const proof = await client.getProof(42n); // null until one lands
```

## Running a runner locally

```bash
export PULSEESCROW_ID=C...
export PULSERUN_SECRET_KEY=S...
export PULSERUN_NETWORK=testnet
pulserun-daemon --once   # one poll cycle, then exit
```

The runner loads each job's image and command from `PULSERUN_JOB_SPECS_FILE`
(see [authenticated job specs](../README.md#authenticated-job-specs)) and only
executes an entry signed by the job's requester. Record an entry with the CLI:

```bash
pulserun run --runner "$RUNNER" --token "$PAYMENT_TOKEN_ID" \
  --max-budget 1.5 --rate 0.001 --max-duration 900 \
  --image node:22-alpine --cmd "pnpm test" --spec-out ./jobs.json
```

## Testing

The suites never touch the network or Docker. Every external dependency is
injected:

- `SorobanRpcServer` / `ContractRpcServer` — fake RPC responses.
- `ContainerRuntime` — a fake container whose wait/logs/inspect you control.
- `EscrowReader` / `EscrowWriter` — a fake escrow (read-only clients need no key).
- `JobSpecStore` — a fake spec source; signatures are made with a real keypair
  in the suite so encoding is exercised, never against a network.
- `DockerExecutor` — the verifier's executor is a fake, so verification tests
  compare hashes without starting a container.

```bash
pnpm --filter @pulserun/cli test
pnpm --filter @pulserun/daemon test
pnpm test:coverage
```

## Building

```bash
pnpm build
node packages/cli/dist/index.js --help
node packages/daemon/dist/index.js --help
```

## Repository layout

See [Architecture](architecture.md) for the module map, and
[`CONTRIBUTING.md`](../CONTRIBUTING.md) for conventions and the PR flow.
