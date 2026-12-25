/**
 * Escrow lifecycle commands.
 *
 * `claim` settles a completed job once the dispute window has elapsed;
 * `dispute` lets the requester challenge a proof inside that window; `cancel`
 * refunds a job the runner never proved; `resolve` lets the admin split a
 * disputed escrow; `set-window` updates the window for future jobs. All five
 * map one-to-one onto `PulseEscrow` entrypoints.
 */

import { type Command } from 'commander';
import {
  PulseRunClient,
  PulseRunError,
  formatTokenAmount,
  parseTokenAmount,
  toJobId,
} from '../client/soroban.js';
import { parseDecimals, resolveConnection, resolveSecretKey } from '../config.js';
import { createLogger, type Logger } from '../ui.js';
import { emitJson } from './run.js';

export interface LifecycleOptions {
  key?: string;
  network?: string;
  rpcUrl?: string;
  contract?: string;
  decimals?: string;
  json?: boolean;
}

export interface ResolveOptions extends LifecycleOptions {
  /** Runner award in token units (`0..=max_budget`). */
  award: string;
}

export interface SetWindowOptions {
  key?: string;
  network?: string;
  rpcUrl?: string;
  contract?: string;
  json?: boolean;
}

export interface LifecycleDependencies {
  logger?: Logger;
  client?: PulseRunClient;
  stdout?: NodeJS.WritableStream;
}

interface LifecycleContext {
  client: PulseRunClient;
  logger: Logger;
  stdout: NodeJS.WritableStream;
  decimals: number;
  jobId: bigint;
  json: boolean;
}

function buildContext(
  jobId: string | number | bigint,
  options: LifecycleOptions,
  deps: LifecycleDependencies,
): LifecycleContext {
  const client =
    deps.client ??
    (() => {
      const endpoints = resolveConnection(options);
      return PulseRunClient.fromSecretKey(resolveSecretKey(options), {
        rpcUrl: endpoints.rpcUrl,
        networkPassphrase: endpoints.networkPassphrase,
        contractId: endpoints.contractId,
      });
    })();

  return {
    client,
    logger: deps.logger ?? createLogger(),
    stdout: deps.stdout ?? process.stdout,
    decimals: parseDecimals(options.decimals),
    jobId: toJobId(jobId),
    json: Boolean(options.json),
  };
}

/** Settles a completed job, paying the runner. */
export async function claimCommand(
  jobId: string | number | bigint,
  options: LifecycleOptions = {},
  deps: LifecycleDependencies = {},
): Promise<{ earnings: bigint; txHash: string; ledger: number }> {
  const ctx = buildContext(jobId, options, deps);
  const result = await ctx.client.claimPayout(ctx.jobId);

  if (ctx.json) {
    emitJson(ctx.stdout, {
      jobId: ctx.jobId.toString(),
      earnings: result.earnings.toString(),
      earningsTokens: formatTokenAmount(result.earnings, ctx.decimals),
      txHash: result.txHash,
      ledger: result.ledger,
    });
  } else {
    ctx.logger.success(
      `Job #${ctx.jobId} settled: runner paid ${formatTokenAmount(result.earnings, ctx.decimals)} ` +
        `(tx ${result.txHash}, ledger ${result.ledger}).`,
    );
  }
  return result;
}

/** Challenges a completed proof inside the dispute window. */
export async function disputeCommand(
  jobId: string | number | bigint,
  options: LifecycleOptions = {},
  deps: LifecycleDependencies = {},
): Promise<{ txHash: string; ledger: number }> {
  const ctx = buildContext(jobId, options, deps);
  const result = await ctx.client.disputeJob(ctx.jobId);

  if (ctx.json) {
    emitJson(ctx.stdout, {
      jobId: ctx.jobId.toString(),
      status: 'Disputed',
      txHash: result.txHash,
      ledger: result.ledger,
    });
  } else {
    ctx.logger.warn(
      `Job #${ctx.jobId} disputed: payout is frozen (tx ${result.txHash}, ledger ${result.ledger}).`,
    );
  }
  return result;
}

/** Refunds a queued job the runner never proved. */
export async function cancelCommand(
  jobId: string | number | bigint,
  options: LifecycleOptions = {},
  deps: LifecycleDependencies = {},
): Promise<{ txHash: string; ledger: number }> {
  const ctx = buildContext(jobId, options, deps);
  const result = await ctx.client.cancelUnclaimedJob(ctx.jobId);

  if (ctx.json) {
    emitJson(ctx.stdout, {
      jobId: ctx.jobId.toString(),
      status: 'Refunded',
      txHash: result.txHash,
      ledger: result.ledger,
    });
  } else {
    ctx.logger.success(
      `Job #${ctx.jobId} refunded to the requester (tx ${result.txHash}, ledger ${result.ledger}).`,
    );
  }
  return result;
}

/** Resolves a disputed job as the admin, splitting the escrow. */
export async function resolveCommand(
  jobId: string | number | bigint,
  options: ResolveOptions,
  deps: LifecycleDependencies = {},
): Promise<{ runnerAward: bigint; txHash: string; ledger: number }> {
  const ctx = buildContext(jobId, options, deps);
  const runnerAward = parseTokenAmount(options.award, ctx.decimals);
  const result = await ctx.client.resolveDispute(ctx.jobId, runnerAward);

  if (ctx.json) {
    emitJson(ctx.stdout, {
      jobId: ctx.jobId.toString(),
      status: 'Resolved',
      runnerAward: runnerAward.toString(),
      runnerAwardTokens: formatTokenAmount(runnerAward, ctx.decimals),
      txHash: result.txHash,
      ledger: result.ledger,
    });
  } else {
    ctx.logger.success(
      `Job #${ctx.jobId} resolved: runner awarded ${formatTokenAmount(runnerAward, ctx.decimals)} ` +
        `(tx ${result.txHash}, ledger ${result.ledger}).`,
    );
  }
  return { ...result, runnerAward };
}

/** Updates the dispute window for jobs created after this call (admin only). */
export async function setWindowCommand(
  seconds: string | number,
  options: SetWindowOptions = {},
  deps: LifecycleDependencies = {},
): Promise<{ disputeWindowSecs: number; txHash: string; ledger: number }> {
  const parsed = typeof seconds === 'number' ? seconds : Number(String(seconds).trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new PulseRunError(
      `Invalid dispute window "${String(seconds)}": expected a whole number of seconds > 0.`,
    );
  }
  const client =
    deps.client ??
    (() => {
      const endpoints = resolveConnection(options);
      return PulseRunClient.fromSecretKey(resolveSecretKey(options), {
        rpcUrl: endpoints.rpcUrl,
        networkPassphrase: endpoints.networkPassphrase,
        contractId: endpoints.contractId,
      });
    })();
  const logger = deps.logger ?? createLogger();
  const stdout = deps.stdout ?? process.stdout;
  const result = await client.updateDisputeWindow(parsed);

  if (options.json) {
    emitJson(stdout, {
      status: 'DisputeWindowUpdated',
      disputeWindowSecs: parsed,
      txHash: result.txHash,
      ledger: result.ledger,
    });
  } else {
    logger.success(
      `Dispute window updated to ${parsed}s for future jobs (tx ${result.txHash}, ledger ${result.ledger}).`,
    );
  }
  return { ...result, disputeWindowSecs: parsed };
}

function attachCommonOptions(command: Command): Command {
  return command
    .argument('<job_id>', 'on-chain job id')
    .option('--key <secret>', 'Stellar secret key (S...) used to sign the call')
    .option('--network <name>', 'testnet | futurenet | mainnet | local')
    .option('--rpc-url <url>', 'Soroban RPC endpoint override')
    .option('--contract <id>', 'PulseEscrow contract ID (C...)')
    .option('--decimals <n>', 'payment token decimal precision', '7')
    .option('--json', 'emit machine-readable JSON');
}

/** Registers `claim`, `dispute`, `cancel`, `resolve` and `set-window` on the root program. */
export function registerLifecycleCommands(program: Command): void {
  attachCommonOptions(
    program
      .command('claim')
      .description('Settle a completed job and pay the runner (after the dispute window).'),
  ).action(async (rawJobId: string, options: LifecycleOptions) => {
    await claimCommand(rawJobId, options);
  });

  attachCommonOptions(
    program
      .command('dispute')
      .description('Challenge a completed proof inside the dispute window.'),
  ).action(async (rawJobId: string, options: LifecycleOptions) => {
    await disputeCommand(rawJobId, options);
  });

  attachCommonOptions(
    program
      .command('cancel')
      .description('Refund a queued job the runner never proved (after max duration).'),
  ).action(async (rawJobId: string, options: LifecycleOptions) => {
    await cancelCommand(rawJobId, options);
  });

  attachCommonOptions(
    program
      .command('resolve')
      .description('Split a disputed job as the configured admin.')
      .requiredOption('--award <amount>', 'runner award in token units (0..=max_budget)'),
  ).action(async (rawJobId: string, options: ResolveOptions) => {
    await resolveCommand(rawJobId, options);
  });

  program
    .command('set-window')
    .description('Update the dispute window for jobs created after this call (admin only).')
    .argument('<seconds>', 'new dispute window in seconds')
    .option('--key <secret>', 'admin Stellar secret key (S...)')
    .option('--network <name>', 'testnet | futurenet | mainnet | local')
    .option('--rpc-url <url>', 'Soroban RPC endpoint override')
    .option('--contract <id>', 'PulseEscrow contract ID (C...)')
    .option('--json', 'emit machine-readable JSON')
    .action(async (seconds: string, options: SetWindowOptions) => {
      await setWindowCommand(seconds, options);
    });
}
