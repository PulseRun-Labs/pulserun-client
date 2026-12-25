/**
 * Runner-side access to the PulseEscrow contract.
 *
 * The daemon needs three reads (`job_count`, `get_job`, `dispute_window`) and
 * two writes (`submit_proof`, `claim_payout`). Keeping them behind the narrow
 * {@link EscrowReader} / {@link EscrowWriter} interfaces lets the runner loop
 * be unit-tested without a network.
 *
 * ## Contract interface (pulserun-core v0.3.0)
 *
 * ```text
 * create_job(requester, runner, payment_token, max_budget,
 *            rate_per_second, max_duration_secs) -> u64
 * submit_proof(runner: Address, proof: ExecutionProof) -> ()
 * claim_payout(job_id: u64) -> i128
 * get_job(job_id: u64) -> ComputeJob
 * get_proof(job_id: u64) -> ExecutionProof
 * job_count() -> u64
 * dispute_window() -> u64
 * ```
 *
 * `payment_token` is any SEP-41 token, including a Stellar Asset Contract (SAC).
 */

import {
  Account,
  type Transaction,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { DaemonError } from './config.js';

/** Contract method names the runner calls. */
export const CONTRACT_METHODS = {
  submitProof: 'submit_proof',
  claimPayout: 'claim_payout',
  getJob: 'get_job',
  getProof: 'get_proof',
  jobCount: 'job_count',
  disputeWindow: 'dispute_window',
  getConfig: 'get_config',
} as const;

/** Contract error code for a job that has no proof yet (`ProofNotFound`). */
export const PROOF_NOT_FOUND_CODE = 4;

/** Extracts a contract error code from an RPC error such as `Error(Contract, #4)`. */
export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

/** Lifecycle statuses, mirroring the contract's `JobStatus`. */
export const JOB_STATUSES = [
  'Queued',
  'Completed',
  'Disputed',
  'Settled',
  'Refunded',
  'Resolved',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** On-chain escrow record, mirroring the contract's `ComputeJob`. */
export interface ComputeJob {
  jobId: bigint;
  requester: string;
  runner: string;
  paymentToken: string;
  maxBudget: bigint;
  ratePerSecond: bigint;
  maxDurationSecs: number;
  /** Dispute window captured when the job was created, in seconds. */
  disputeWindowSecs: number;
  status: JobStatus;
  createdAt: number;
  completedAt: number;
  outputHash: string;
}

export interface TxResult {
  txHash: string;
  ledger: number;
}

/** On-chain proof record, mirroring `ExecutionProof`. */
export interface ExecutionProofRecord {
  jobId: bigint;
  durationSecs: number;
  exitCode: number;
  outputHash: string;
}

export interface ClaimResult extends TxResult {
  earnings: bigint;
}

export interface SubmitProofParams {
  jobId: bigint;
  durationSecs: number;
  exitCode: number;
  /** 32 raw SHA-256 bytes (or a hex digest). */
  outputHash: Uint8Array | string;
}

/** Read surface the watcher depends on. */
export interface EscrowReader {
  jobCount(): Promise<bigint>;
  getJob(jobId: bigint): Promise<ComputeJob>;
  disputeWindow(): Promise<number>;
}

/** Write surface the runner depends on. */
export interface EscrowWriter {
  submitProof(params: SubmitProofParams): Promise<TxResult>;
  claimPayout(jobId: bigint): Promise<ClaimResult>;
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DaemonError(`Contract returned an unexpected value for "${field}".`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value === 'string') return value;
  throw new DaemonError(`Contract returned a non-string "${field}".`);
}

function asBigInt(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new DaemonError(`Contract returned a non-integer "${field}".`);
}

function asInt(value: unknown, field: string): number {
  return Number(asBigInt(value, field));
}

function bytesToHex(value: unknown): string {
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'string') return value.startsWith('0x') ? value : `0x${value}`;
  throw new DaemonError('Contract returned a non-bytes output hash.');
}

/** Maps the contract's `status` field to a {@link JobStatus}. */
export function decodeJobStatus(value: unknown): JobStatus {
  if (typeof value === 'string') {
    const match = JOB_STATUSES.find((status) => status.toLowerCase() === value.toLowerCase());
    if (match) return match;
    throw new DaemonError(`Unknown job status "${value}".`);
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    const status = JOB_STATUSES[Number(value)];
    if (status) return status;
    throw new DaemonError(`Unknown job status discriminant ${String(value)}.`);
  }
  throw new DaemonError('The contract did not return a usable job status.');
}

/** Converts the native value returned by `get_proof` into a record. */
export function decodeExecutionProof(value: unknown): ExecutionProofRecord {
  const raw = asRecord(value, 'ExecutionProof');
  return {
    jobId: asBigInt(raw['job_id'] ?? raw['jobId'], 'job_id'),
    durationSecs: asInt(raw['duration_secs'] ?? raw['durationSecs'], 'duration_secs'),
    exitCode: asInt(raw['exit_code'] ?? raw['exitCode'], 'exit_code'),
    outputHash: bytesToHex(raw['output_hash'] ?? raw['outputHash']),
  };
}

/** Converts the native value returned by `get_job` into a {@link ComputeJob}. */
export function decodeComputeJob(value: unknown): ComputeJob {
  const raw = asRecord(value, 'ComputeJob');
  return {
    jobId: asBigInt(raw['job_id'] ?? raw['jobId'], 'job_id'),
    requester: asString(raw['requester'], 'requester'),
    runner: asString(raw['runner'], 'runner'),
    paymentToken: asString(raw['payment_token'] ?? raw['paymentToken'], 'payment_token'),
    maxBudget: asBigInt(raw['max_budget'] ?? raw['maxBudget'], 'max_budget'),
    ratePerSecond: asBigInt(raw['rate_per_second'] ?? raw['ratePerSecond'], 'rate_per_second'),
    maxDurationSecs: asInt(raw['max_duration_secs'] ?? raw['maxDurationSecs'], 'max_duration_secs'),
    disputeWindowSecs: asInt(
      raw['dispute_window_secs'] ?? raw['disputeWindowSecs'],
      'dispute_window_secs',
    ),
    status: decodeJobStatus(raw['status']),
    createdAt: asInt(raw['created_at'] ?? raw['createdAt'], 'created_at'),
    completedAt: asInt(raw['completed_at'] ?? raw['completedAt'], 'completed_at'),
    outputHash: bytesToHex(raw['output_hash'] ?? raw['outputHash']),
  };
}

// ---------------------------------------------------------------------------
// RPC server
// ---------------------------------------------------------------------------

/** The subset of `rpc.Server` the runner needs, so tests can fake it. */
export interface ContractRpcServer {
  getAccount(address: string): Promise<Account>;
  prepareTransaction(tx: Transaction): Promise<Transaction>;
  sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse>;
  pollTransaction(
    hash: string,
    options?: { attempts?: number },
  ): Promise<rpc.Api.GetTransactionResponse>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
}

export interface RunnerEscrowOptions {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  /**
   * Runner secret key used to sign `submit_proof` and `claim_payout`. Omit it
   * for read-only use (the verifier and any observer), where every simulated
   * read still works but writes throw.
   */
  secretKey?: string;
  /** RPC override, primarily for tests. */
  server?: ContractRpcServer;
  /** Transaction fee in stroops; defaults to `BASE_FEE`. */
  fee?: string;
  pollAttempts?: number;
}

/**
 * Reads and writes the PulseEscrow contract on behalf of a runner.
 *
 * The signer is optional: reads are simulated and need no key, so the same
 * class backs the daemon, the CLI-side status view and the read-only verifier.
 */
export class RunnerEscrow implements EscrowReader, EscrowWriter {
  private readonly server: ContractRpcServer;
  private readonly keypair: Keypair | undefined;
  private readonly fee: string;
  private readonly pollAttempts: number;
  private readonly contractId: string;

  constructor(private readonly options: RunnerEscrowOptions) {
    if (!options.contractId) {
      throw new DaemonError('A PulseEscrow contract ID is required.');
    }
    this.contractId = options.contractId;
    this.keypair = options.secretKey ? parseSecretKey(options.secretKey) : undefined;
    this.fee = options.fee ?? BASE_FEE;
    this.pollAttempts = options.pollAttempts ?? 10;
    this.server =
      options.server ??
      new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith('http://') });
  }

  /** The runner public key that signs every write, when a secret was supplied. */
  get publicKey(): string | undefined {
    return this.keypair?.publicKey();
  }

  private requireKeypair(): Keypair {
    if (!this.keypair) {
      throw new DaemonError('A Stellar secret key is required to sign this transaction.');
    }
    return this.keypair;
  }

  // -- reads ----------------------------------------------------------------

  async jobCount(): Promise<bigint> {
    return asBigInt(scValToNative(await this.simulate(CONTRACT_METHODS.jobCount)), 'job_count');
  }

  async getJob(jobId: bigint): Promise<ComputeJob> {
    const retval = await this.simulate(
      CONTRACT_METHODS.getJob,
      nativeToScVal(jobId, { type: 'u64' }),
    );
    return decodeComputeJob(scValToNative(retval));
  }

  async disputeWindow(): Promise<number> {
    const retval = await this.simulate(CONTRACT_METHODS.disputeWindow);
    return asInt(scValToNative(retval), 'dispute_window');
  }

  /**
   * Reads a job's proof, or `null` when the runner has not proved it yet.
   * `ProofNotFound` is an expected state, not an error.
   */
  async getProof(jobId: bigint): Promise<ExecutionProofRecord | null> {
    try {
      const retval = await this.simulate(
        CONTRACT_METHODS.getProof,
        nativeToScVal(jobId, { type: 'u64' }),
      );
      return decodeExecutionProof(scValToNative(retval));
    } catch (error) {
      if (
        error instanceof DaemonError &&
        contractErrorCode(error.message) === PROOF_NOT_FOUND_CODE
      ) {
        return null;
      }
      throw error;
    }
  }

  // -- writes ---------------------------------------------------------------

  async submitProof(params: SubmitProofParams): Promise<TxResult> {
    const signer = this.requireKeypair();
    const operation = this.contract().call(
      CONTRACT_METHODS.submitProof,
      new Address(signer.publicKey()).toScVal(),
      encodeExecutionProof(params),
    );
    const { txHash, ledger } = await this.invoke(operation);
    return { txHash, ledger };
  }

  async claimPayout(jobId: bigint): Promise<ClaimResult> {
    const operation = this.contract().call(
      CONTRACT_METHODS.claimPayout,
      nativeToScVal(jobId, { type: 'u64' }),
    );
    const { txHash, ledger, returnValue } = await this.invoke(operation);
    const earnings = returnValue ? asBigInt(scValToNative(returnValue), 'earnings') : 0n;
    return { txHash, ledger, earnings };
  }

  // -- internals ------------------------------------------------------------

  private contract(): Contract {
    return new Contract(this.contractId);
  }

  private async simulate(method: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal> {
    const account = await this.resolveSourceAccount();
    const transaction = new TransactionBuilder(account, {
      fee: this.fee,
      networkPassphrase: this.options.networkPassphrase,
    })
      .addOperation(this.contract().call(method, ...args))
      .setTimeout(30)
      .build();

    const simulation = await this.server.simulateTransaction(transaction);
    if (rpc.Api.isSimulationError(simulation)) {
      throw new DaemonError(`Simulating ${method} failed: ${simulation.error}`);
    }
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new DaemonError(`Simulating ${method} returned no value.`);
    }
    return simulation.result.retval;
  }

  /**
   * Source account for a transaction. Reads use a throwaway account when no
   * key is configured, so an observer can simulate without holding funds.
   */
  private async resolveSourceAccount(): Promise<Account> {
    const keypair = this.keypair;
    if (keypair) return this.server.getAccount(keypair.publicKey());
    return new Account(Keypair.random().publicKey(), '0');
  }

  private async invoke(
    operation: xdr.Operation,
  ): Promise<{ txHash: string; ledger: number; returnValue?: xdr.ScVal }> {
    const signer = this.requireKeypair();
    const account = await this.resolveSourceAccount();
    const transaction = new TransactionBuilder(account, {
      fee: this.fee,
      networkPassphrase: this.options.networkPassphrase,
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const prepared = await this.server.prepareTransaction(transaction);
    prepared.sign(signer);

    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new DaemonError(`The network rejected the transaction (${sent.hash}).`);
    }

    const confirmation = await this.server.pollTransaction(sent.hash, {
      attempts: this.pollAttempts,
    });
    if (confirmation.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new DaemonError(
        `Transaction did not confirm (status: ${confirmation.status}, tx: ${sent.hash}).`,
      );
    }

    return {
      txHash: sent.hash,
      ledger: confirmation.ledger,
      returnValue: confirmation.returnValue,
    };
  }
}

/** Encodes an `ExecutionProof` argument as the contract's map ScVal. */
export function encodeExecutionProof(params: SubmitProofParams): xdr.ScVal {
  const exitCode = Math.trunc(params.exitCode);
  if (!Number.isInteger(exitCode) || exitCode < -2_147_483_648 || exitCode > 2_147_483_647) {
    throw new DaemonError(`Exit code ${String(params.exitCode)} is not a signed 32-bit integer.`);
  }
  if (!Number.isInteger(params.durationSecs) || params.durationSecs <= 0) {
    throw new DaemonError('The proof duration must be a whole number of seconds > 0.');
  }

  const hash = toOutputHashBytes(params.outputHash);
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('job_id'),
      val: nativeToScVal(params.jobId, { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('duration_secs'),
      val: nativeToScVal(params.durationSecs, { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('exit_code'),
      val: nativeToScVal(exitCode, { type: 'i32' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('output_hash'),
      val: nativeToScVal(hash, { type: 'bytes' }),
    }),
  ]);
}

/** Normalises a hex digest or raw bytes into the 32 bytes the contract wants. */
export function toOutputHashBytes(value: Uint8Array | string): Uint8Array {
  const bytes =
    typeof value === 'string'
      ? Buffer.from(value.trim().toLowerCase().replace(/^0x/, ''), 'hex')
      : Buffer.from(value);
  if (bytes.length !== 32) {
    throw new DaemonError(`Output hash must be 32 bytes; received ${bytes.length}.`);
  }
  return new Uint8Array(bytes);
}

function parseSecretKey(secret: string): Keypair {
  try {
    return Keypair.fromSecret(secret.trim());
  } catch (error) {
    throw new DaemonError('Could not parse PULSERUN_SECRET_KEY: expected an S... seed.', {
      cause: error,
    });
  }
}
