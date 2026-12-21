import {
  rpc,
  Horizon,
  TransactionBuilder,
  Transaction,
  FeeBumpTransaction,
  Contract,
  Networks,
  xdr,
  scValToNative,
} from "@stellar/stellar-sdk";
import { NETWORK, ADMIN_PUBLIC_KEY, resolveSorobanUrl } from "@/config/network";
import { AppErrorType } from "@/types";
import type { AppError, TransactionResult } from "@/types";
import * as cache from "@/services/cache";
import { createLogger } from "@/utils/logger";

const log = createLogger("soroban");

const XLM_BALANCE_TTL = 15_000;

// ── Simulation source account ─────────────────────────────────────────────────
// Read-only simulations need any funded Stellar account as the tx source —
// it is NOT used for signing, only for sequence-number lookup. This lets the
// markets/leaderboard load BEFORE the user connects a wallet.
//
// Priority: connected wallet > admin key (the deployer, always funded & exists).
// We deliberately do NOT keep a third hardcoded fallback — the admin/deployer
// account always exists on the network the contracts were deployed to, so it
// is the most reliable anonymous source. A wrong fallback (e.g. an account that
// does not exist on this network) causes "Account not found" and makes the app
// appear to require a wallet before showing data.
let _connectedWallet: string | null = null;

/** Call this when the user connects their wallet so simulations use their account. */
export function setSimulationSource(publicKey: string | null): void {
  _connectedWallet = publicKey;
}

/** Returns the best available source account for read-only simulations. */
export function getSimulationSource(): string {
  return _connectedWallet || ADMIN_PUBLIC_KEY;
}

// ── Server singletons ─────────────────────────────────────────────────────────

let _sorobanServer: rpc.Server | null = null;
let _horizonServer: Horizon.Server | null = null;

/**
 * Get a rpc.Server instance for the configured network.
 */
export function getSorobanServer(): rpc.Server {
  if (!_sorobanServer) {
    // Resolve at call-time (not module-eval) so the browser correctly picks the
    // same-origin /api/rpc proxy even if this module was first imported on the
    // server. NETWORK.sorobanUrl already does the browser-vs-server selection.
    const url = resolveSorobanUrl();
    _sorobanServer = new rpc.Server(url, {
      allowHttp: url.startsWith("http://"),
    });
  }
  return _sorobanServer;
}

/**
 * Get a Horizon.Server instance for the configured network.
 */
export function getHorizonServer(): Horizon.Server {
  if (!_horizonServer) {
    _horizonServer = new Horizon.Server(NETWORK.url);
  }
  return _horizonServer;
}

/**
 * Fetch native XLM balance for an account via Horizon.
 * Returns balance in XLM (human-readable units, e.g. 100.5).
 */
export async function getXlmBalance(publicKey: string): Promise<number> {
  const cacheKey = `xlm_balance_${publicKey}`;
  const cached = cache.get<number>(cacheKey);
  if (cached !== null && cached !== undefined) return cached;

  try {
    const server = getHorizonServer();
    const account = await server.loadAccount(publicKey);
    const nativeBalance = account.balances.find(
      (b: { asset_type: string }) => b.asset_type === "native"
    );
    const balance = nativeBalance
      ? parseFloat((nativeBalance as { balance: string }).balance)
      : 0;
    cache.set(cacheKey, balance, XLM_BALANCE_TTL);
    return balance;
  } catch {
    return 0;
  }
}

// ── Network passphrase helper ─────────────────────────────────────────────────

function getNetworkPassphrase(): string {
  if (NETWORK.passphrase === Networks.TESTNET) return Networks.TESTNET;
  if (NETWORK.passphrase === Networks.PUBLIC) return Networks.PUBLIC;
  return NETWORK.passphrase;
}

// ── Transaction polling ───────────────────────────────────────────────────────

const INITIAL_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 8_000;
const MAX_POLL_ATTEMPTS = 45;

/**
 * Poll the Soroban RPC getTransaction endpoint until the tx is confirmed
 * (success or failure) or we time out.
 */
async function pollTransaction(
  server: rpc.Server,
  hash: string
): Promise<rpc.Api.GetTransactionResponse> {
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
    const response = await server.getTransaction(hash);

    if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return response;
    }
    if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
      return response;
    }

    if (i < MAX_POLL_ATTEMPTS - 1) {
      const delay = Math.min(
        INITIAL_POLL_INTERVAL_MS * (2 ** i),
        MAX_POLL_INTERVAL_MS
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw createAppError(
    AppErrorType.TIMEOUT,
    "Transaction confirmation timed out",
    `Hash: ${hash} — transaction may still confirm; check the explorer before retrying`
  );
}

/** Continue checking a transaction that was already accepted by the RPC. */
export async function resumeTransaction(hash: string): Promise<TransactionResult> {
  const response = await pollTransaction(getSorobanServer(), hash);

  if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { success: true, hash };
  }

  const onChainError = extractOnChainError(response);
  return {
    success: false,
    hash,
    error: friendlyContractError(onChainError) ?? `Transaction failed: ${onChainError}`,
  };
}

/**
 * Ask the server-side `/api/fee-bump` route to wrap an already-signed
 * transaction in a sponsor-paid fee bump. Returns the signed fee-bump XDR, or
 * null when no sponsor is configured or the request fails for any reason —
 * callers fall back to submitting the plain signed transaction (user pays).
 */
async function requestFeeBump(signedTxXdr: string, preparedFee: string): Promise<string | null> {
  if (typeof window === "undefined") return null;

  try {
    const res = await fetch("/api/fee-bump", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedTxXdr, preparedFee }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.sponsored && typeof data.feeBumpXdr === "string" ? data.feeBumpXdr : null;
  } catch {
    return null;
  }
}

// ── Core: buildAndSendTx ──────────────────────────────────────────────────────

/**
 * Build, simulate, sign, and submit a Soroban contract call transaction.
 *
 * @param publicKey — Caller's Stellar public key
 * @param contractId — Deployed contract address (C...)
 * @param method — Contract function name
 * @param args — Array of xdr.ScVal arguments
 * @param signTransaction — Wallet sign function (XDR in → signed XDR out)
 * @returns TransactionResult with success status and hash or error
 */
export async function buildAndSendTx(
  publicKey: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  signTransaction: (xdr: string) => Promise<string>,
  onSubmitted?: (hash: string) => void
): Promise<TransactionResult> {
  const server = getSorobanServer();

  try {
    // 1. Load the source account (for sequence number)
    const sourceAccount = await server.getAccount(publicKey);

    // 2. Build the contract call operation
    const contract = new Contract(contractId);
    const operation = contract.call(method, ...args);
    
    const INCLUSION_FEE = "50000"; // 0.005 XLM inclusion buffer
    const tx = new TransactionBuilder(sourceAccount, {
      fee: INCLUSION_FEE,
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(operation)
      .setTimeout(900)
      .build();

    // 4. Simulate + prepare — adds the exact resource fee on top of the
    //    inclusion fee above, and embeds the footprint. We sign this directly
    //    so the Soroban resource data is preserved (cloning drops it).
    let prepared;
    try {
      prepared = await server.prepareTransaction(tx);
    } catch (simErr) {
      log.error("simulation/prepare failed", { method, err: simErr });
      const simMsg = simErr instanceof Error ? simErr.message : String(simErr);
      return {
        success: false,
        error: friendlyContractError(simMsg) ?? `Simulation failed: ${simMsg}`,
      };
    }

    // 6. Sign the prepared transaction (footprint + resource fee intact).
    const txXdr = prepared.toXDR();
    let signedXdr: string;
    try {
      signedXdr = await signTransaction(txXdr);
    } catch (signErr) {
      log.error("wallet signing failed", { method, err: signErr });
      const signMsg = signErr instanceof Error ? signErr.message : extractErrorMessage(signErr);
      return {
        success: false,
        error: `Signing failed: ${signMsg}`,
      };
    }

    // 7. Reconstruct and submit (with fee bump if sponsor is configured)
    const parsedTx = TransactionBuilder.fromXDR(
      signedXdr,
      getNetworkPassphrase()
    );

    let txToSubmit: Transaction | FeeBumpTransaction = parsedTx;

    // Fee Sponsorship: ask the server to wrap this in a FeeBumpTransaction so
    // the sponsor pays the resource fee and the user pays nothing. The sponsor
    // secret key never reaches the browser — it is read and used only in
    // `/api/fee-bump` (see that route for why). This call signs nothing new on
    // the user's behalf; it only wraps the transaction the user already signed.
    if (parsedTx instanceof Transaction) {
      try {
        const feeBumpXdr = await requestFeeBump(signedXdr, prepared.fee);
        if (feeBumpXdr) {
          txToSubmit = TransactionBuilder.fromXDR(feeBumpXdr, getNetworkPassphrase());
          log.info("fee bump applied by sponsor", { method });
        }
      } catch (bumpErr) {
        log.warn("fee bump request failed, falling back to user-paid", { method, err: bumpErr });
      }
    }

    const sendResponse = await server.sendTransaction(txToSubmit);

    // 7. Check immediate send status
    if (sendResponse.status === "ERROR") {
      const errorDetail = extractSendError(sendResponse);
      log.error("transaction rejected", { method, hash: sendResponse.hash, detail: errorDetail });
      return {
        success: false,
        error: `Transaction rejected: ${errorDetail}`,
      };
    }

    if (sendResponse.status === "TRY_AGAIN_LATER") {
      return {
        success: false,
        error: "Network busy — please try again in a few seconds",
      };
    }

    // Record the accepted transaction before polling so callers can recover
    // after a page reload.
    try {
      onSubmitted?.(sendResponse.hash);
    } catch (callbackError) {
      log.warn("could not record submitted transaction", {
        hash: sendResponse.hash,
        err: callbackError,
      });
    }

    // 8. Poll for confirmation. A timeout does not mean the transaction failed:
    // it may still confirm after this bounded polling window.
    try {
      return await resumeTransaction(sendResponse.hash);
    } catch (err) {
      if (isAppError(err) && err.type === AppErrorType.TIMEOUT) {
        return {
          success: false,
          status: "pending",
          hash: sendResponse.hash,
          error: `${err.message}. It may still confirm—check the transaction before retrying.`,
        };
      }
      throw err;
    }
  } catch (err) {
    log.error("buildAndSendTx unexpected error", { method, err });
    throw classifyError(err);
  }
}

// ── Read-only simulation ──────────────────────────────────────────────────────

/**
 * Simulate a read-only contract call and return the parsed native result.
 * Does NOT submit the transaction — used for view functions (getMarket, etc.).
 *
 * @param publicKey — Any valid Stellar public key (used as tx source for sim)
 * @param contractId — Deployed contract address
 * @param method — Contract function name
 * @param args — Array of xdr.ScVal arguments
 * @returns Parsed native JS value from the contract return
 */
// ── Source-account cache for read-only simulations ───────────────────────────
// Read-only simulations don't care about the sequence number — the host ignores
// it. So we fetch the source account ONCE and reuse it for ~60s across every
// simulation, eliminating a full network round-trip (getAccount) per read.
// This is the single biggest win for 100s of concurrent users hitting the
// markets/leaderboard pages: each read drops from 2 round-trips to 1.
let _simAccount: { account: Awaited<ReturnType<rpc.Server["getAccount"]>>; key: string; expiry: number } | null = null;
const SIM_ACCOUNT_TTL = 60_000;

async function getSimAccount(publicKey: string) {
  const now = Date.now();
  if (_simAccount && _simAccount.key === publicKey && now < _simAccount.expiry) {
    return _simAccount.account;
  }
  const account = await getSorobanServer().getAccount(publicKey);
  _simAccount = { account, key: publicKey, expiry: now + SIM_ACCOUNT_TTL };
  return account;
}

export async function simulateTransaction<T = unknown>(
  publicKey: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<T> {
  const server = getSorobanServer();

  try {
    const sourceAccount = await getSimAccount(publicKey);
    const contract = new Contract(contractId);
    const operation = contract.call(method, ...args);

    const tx = new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(operation)
      .setTimeout(30)
      .build();

    const simResponse = await server.simulateTransaction(tx);

    // Check for simulation error
    if (rpc.Api.isSimulationError(simResponse)) {
      const friendly = friendlyContractError(String(simResponse.error ?? ""));
      throw createAppError(
        AppErrorType.SIMULATION,
        friendly ?? "Simulation failed",
        simResponse.error
      );
    }

    // Extract return value from successful simulation
    if (
      rpc.Api.isSimulationSuccess(simResponse) &&
      simResponse.result
    ) {
      return scValToNative(simResponse.result.retval) as T;
    }

    throw createAppError(
      AppErrorType.SIMULATION,
      "Simulation returned no result"
    );
  } catch (err) {
    if (isAppError(err)) throw err;
    throw classifyError(err);
  }
}

// ── Error classification ──────────────────────────────────────────────────────

/**
 * Extract a useful error message from various error types.
 */
function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null) {
    // AppError shape
    if ("message" in err && typeof (err as { message: unknown }).message === "string") {
      const msg = (err as { message: string }).message;
      const details = "details" in err ? (err as { details: string }).details : "";
      return details ? `${msg}: ${details}` : msg;
    }
    // Try JSON stringification for unknown objects
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * Extract error info from a sendTransaction ERROR response.
 */
function extractSendError(response: rpc.Api.SendTransactionResponse): string {
  try {
    if (response.errorResult) {
      return `Error result: ${JSON.stringify(response.errorResult)}`;
    }
    if (response.diagnosticEvents && response.diagnosticEvents.length > 0) {
      return `Diagnostic events: ${response.diagnosticEvents.length} event(s)`;
    }
  } catch {
    // ignore parse errors
  }
  return response.status;
}

/**
 * Extract error details from a failed on-chain transaction response.
 */
function extractOnChainError(response: rpc.Api.GetTransactionResponse): string {
  try {
    if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
      return `On-chain error: ${JSON.stringify(response.resultXdr.result())}`;
    }
  } catch {
    // ignore parse errors
  }
  return "Unknown on-chain error — check Stellar explorer for details";
}

/**
 * User-facing text for each MarketError code in contracts/prediction_market.
 * Keep in step with the enum: a new code without an entry falls back to the raw text.
 */
export const MARKET_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  1: "The market contract is already set up.",
  2: "The market contract hasn't been set up yet.",
  3: "Only the market admin can do this.",
  4: "This market no longer exists.",
  5: "This market has closed for betting.",
  6: "This market hasn't closed yet, so it can't be resolved.",
  7: "This market has already been resolved.",
  8: "This market was cancelled.",
  9: "This market hasn't been resolved yet.",
  10: "Your bet is below the minimum amount.",
  11: "You already bet on the other side of this market.",
  12: "You've already claimed winnings for this market.",
  13: "You don't have a bet on this market.",
  14: "Enter a valid amount.",
  15: "There are no fees to withdraw.",
  16: "Only the designated resolver can resolve this market.",
  17: "This market has reached its bet limit.",
  18: "You're not authorized to do this.",
  19: "This market hasn't been cancelled.",
  20: "Too many requests. Please wait a moment and try again.",
  21: "A resolution has already been submitted for this market.",
  22: "No resolution has been submitted for this market yet.",
  23: "This resolution has already been challenged.",
  24: "The challenge window hasn't closed yet.",
  25: "The challenge window has closed.",
  26: "This action isn't allowed in the market's current state.",
  27: "The bond is below the required minimum.",
  28: "The market question is empty or too long.",
  29: "The market duration is outside the allowed range.",
  30: "This market doesn't have enough liquidity on both sides yet.",
  31: "There is no pending admin change to accept.",
  32: "That category isn't allowed.",
  33: "Betting and market creation are temporarily paused. Please try again later.",
};

/** Numeric contract error code from host error text such as `Error(Contract, #5)`, or null. */
export function parseContractErrorCode(message: string): number | null {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

/** Friendly message for a raw error text that names a known market error code, or null. */
export function friendlyContractError(message: string): string | null {
  const code = parseContractErrorCode(message);
  return code === null ? null : MARKET_ERROR_MESSAGES[code] ?? null;
}

function classifyError(err: unknown): AppError {
  const message = extractErrorMessage(err);
  const lower = message.toLowerCase();

  // Insufficient XLM — the native token SAC traps with Error(Contract, #10)
  // and "resulting balance is not within the allowed range" when the transfer
  // would push the account below its locked minimum reserve. Check this FIRST
  // (before the generic contract/simulation branches) so users get a clear,
  // actionable message instead of a raw HostError.
  if (
    lower.includes("allowed range") ||
    lower.includes("balance is not within") ||
    (lower.includes("#10") && lower.includes("transfer")) ||
    lower.includes("insufficient balance") ||
    lower.includes("underfunded")
  ) {
    return createAppError(
      AppErrorType.CONTRACT,
      "Insufficient XLM balance",
      "Your wallet doesn't have enough free XLM for this bet. Stellar keeps ~1 XLM locked as the account reserve, plus a small network fee. Try a smaller amount or top up your wallet."
    );
  }

  // Market contract errors: translate the code to a clear message. This runs after the
  // XLM check above, which also uses the native token's #10 code.
  const marketMessage = friendlyContractError(message);
  if (marketMessage) {
    return createAppError(AppErrorType.CONTRACT, marketMessage, message);
  }

  // Network errors
  if (
    lower.includes("fetch") ||
    lower.includes("network") ||
    lower.includes("econnrefused") ||
    lower.includes("timeout") ||
    lower.includes("aborted")
  ) {
    return createAppError(
      AppErrorType.NETWORK,
      "Network request failed — check your connection",
      message
    );
  }

  // Wallet / signing errors
  if (
    lower.includes("rejected") ||
    lower.includes("denied") ||
    lower.includes("cancelled") ||
    lower.includes("wallet") ||
    lower.includes("sign")
  ) {
    return createAppError(
      AppErrorType.WALLET,
      "Wallet operation cancelled",
      message
    );
  }

  // Simulation errors
  if (
    lower.includes("simulation") ||
    lower.includes("host invocation failed") ||
    lower.includes("contract execution") ||
    lower.includes("restore")
  ) {
    return createAppError(
      AppErrorType.SIMULATION,
      "Contract simulation failed — the contract may have rejected this action",
      message
    );
  }

  // Contract errors (on-chain failures)
  if (
    lower.includes("contract") ||
    lower.includes("invoke") ||
    lower.includes("wasm")
  ) {
    return createAppError(
      AppErrorType.CONTRACT,
      "Contract call failed",
      message
    );
  }

  // Default: show the actual error instead of a generic message
  return createAppError(AppErrorType.NETWORK, message || "Transaction failed", message);
}

function createAppError(
  type: AppErrorType,
  message: string,
  details?: string
): AppError {
  return { type, message, details };
}

function isAppError(err: unknown): err is AppError {
  return (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    "message" in err
  );
}
