import { ethers } from "ethers";
import { calcTxCost } from "./util";
import { stableRetry } from "./retry";
import { UploadResult, GasFeeOptions, ResolvedGasFees, DEFAULT_PRIORITY_FEE_PER_GAS,
    CHAIN_PRIORITY_FEE_FLOOR_PER_GAS, DEFAULT_GAS_INCREASE_PERCENT,
    LEGACY_GAS_CHAIN_IDS, AVALANCHE_GAS_CHAIN_IDS, AVALANCHE_MIN_BASE_FEE_PER_GAS } from "../param";

/**
 * Upper bound for waiting on a transaction receipt. A transaction that is
 * dropped from the mempool never produces a receipt, so an unbounded wait
 * would hang the caller forever.
 */
const DEFAULT_RECEIPT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Delays between broadcast attempts. A transaction is signed before the first
 * attempt, so a retry re-sends identical bytes and cannot create a second one.
 */
const BROADCAST_RETRY_DELAYS_MS = [500, 1500, 3000];

/**
 * Transport-level failure: the request may never have reached the node, so
 * re-sending is safe. JSON-RPC failures (a revert, insufficient funds, ...) are
 * deliberately excluded because they would fail identically on a retry.
 */
function isTransportError(error: unknown): boolean {
    const err = error as {
        code?: string; message?: string; statusCode?: number;
        response?: { statusCode?: number };
        cause?: { code?: string; message?: string };
    };
    const code = String(err?.code ?? err?.cause?.code ?? '');
    if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND',
        'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET'].includes(code)) {
        return true;
    }
    const status = err?.statusCode ?? err?.response?.statusCode;
    if (typeof status === 'number' && (status === 429 || status >= 500)) return true;
    const message = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`.toLowerCase();
    return message.includes('socket hang up') || message.includes('fetch failed')
        || message.includes('network error');
}

/**
 * The node already holds this transaction (or its nonce) and reports it instead
 * of accepting a duplicate. The hash then decides whether it is our transaction.
 */
function isAlreadyBroadcast(error: unknown): boolean {
    const err = error as { code?: string; message?: string; shortMessage?: string };
    const message = `${err?.message ?? ''} ${err?.shortMessage ?? ''}`.toLowerCase();
    return err?.code === 'NONCE_EXPIRED' || err?.code === 'REPLACEMENT_UNDERPRICED'
        || message.includes('already known') || message.includes('known transaction')
        || message.includes('already imported') || message.includes('nonce too low');
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Normalise the base-fee multiplier (percentage of the latest block's base
// fee). A value below 100 would cap maxFeePerGas under the current base fee and
// guarantee rejection, so only >= 100 is accepted.
function normalizeGasIncrease(gasIncrease?: number): bigint {
    if (gasIncrease === undefined) return BigInt(DEFAULT_GAS_INCREASE_PERCENT);
    if (!Number.isInteger(gasIncrease) || gasIncrease < 100) {
        throw new Error(`Invalid gasIncrease: expected an integer percentage >= 100, got ${gasIncrease}.`);
    }
    return BigInt(gasIncrease);
}

// ====================== Main Class ======================
/**
 * Generic transaction sender: owns the provider and wallet, and exposes
 * gas price / send / receipt helpers used by the calldata upload path.
 * Transactions are sent strictly one at a time; callers must await
 * confirmation before sending the next transaction.
 *
 * Without a private key the sender is read-only: it can still be used as a
 * Contract runner and for gas-fee resolution, but sending throws.
 */
export class TxSender {
    readonly #provider: ethers.JsonRpcProvider;
    readonly #wallet?: ethers.Wallet;
    #chainId?: number;

    constructor(rpc: string, privateKey?: string) {
        this.#provider = new ethers.JsonRpcProvider(rpc);
        this.#wallet = privateKey ? new ethers.Wallet(privateKey, this.#provider) : undefined;
    }

    /**
     * Provider used for read-only calls (eth_call / gas estimation), so
     * read paths work without a private key.
     */
    get provider(): ethers.JsonRpcProvider {
        return this.#provider;
    }

    async getChainId(): Promise<number> {
        if (this.#chainId === undefined) {
            const network = await stableRetry(() => this.#provider.getNetwork());
            this.#chainId = Number(network.chainId);
        }
        return this.#chainId;
    }

    // ====================== Gas API ======================
    async getFeeData(): Promise<ethers.FeeData> {
        return await stableRetry(() => this.#provider.getFeeData());
    }

    /**
     * Base fee of the latest block (EIP-1559), or null on legacy chains.
     */
    async getBaseFee(): Promise<bigint | null> {
        const block = await stableRetry(() => this.#provider.getBlock('latest'));
        return block?.baseFeePerGas ?? null;
    }

    /**
     * Static minimum priority fee configured for the current chain.
     */
    async getDefaultPriorityFee(): Promise<bigint> {
        const chainId = await this.getChainId();
        return CHAIN_PRIORITY_FEE_FLOOR_PER_GAS[chainId] ?? DEFAULT_PRIORITY_FEE_PER_GAS;
    }

    /**
     * Resolve concrete gas fees for a transaction, by chain fee model:
     * - Legacy chains (no base fee, e.g. BNB Chain): a single gasPrice paid in full,
     *   taken from the node unless overridden via custom.gasPrice.
     * - Avalanche C-Chain: EIP-1559 with a protocol-enforced minimum base fee of
     *   25 nAVAX; the node-reported base fee is clamped to that floor.
     * - Other (EIP-1559) chains: tip defaults to the static per-chain minimum,
     *   with a 125 wei fallback for unlisted chains; maxFeePerGas defaults to
     *   gasIncrease% of baseFee (120 = 1.2x) + tip, baseFee from the latest block.
     * Caller-provided fields take precedence. effectiveGasPrice is the expected
     * price actually charged per gas unit.
     */
    async resolveGasFees(custom: GasFeeOptions = {}): Promise<ResolvedGasFees> {
        const chainId = await this.getChainId();
        const isLegacyChain = LEGACY_GAS_CHAIN_IDS.has(chainId);
        let baseFee = isLegacyChain ? null : await this.getBaseFee();

        // Avalanche C-Chain enforces a minimum base fee of 25 nAVAX; clamp to the
        // floor so an under-reporting RPC can never yield an under-priced cap.
        if (AVALANCHE_GAS_CHAIN_IDS.has(chainId) &&
            (baseFee == null || baseFee < AVALANCHE_MIN_BASE_FEE_PER_GAS)) {
            baseFee = AVALANCHE_MIN_BASE_FEE_PER_GAS;
        }

        if (baseFee != null) {
            const maxPriorityFeePerGas = custom.maxPriorityFeePerGas ?? await this.getDefaultPriorityFee();
            // Only derive the buffered base fee when the caller did not pin a
            // maxFeePerGas; in that case an invalid gasIncrease must not throw.
            const bufferedBaseFee = custom.maxFeePerGas == null
                ? (baseFee * normalizeGasIncrease(custom.gasIncrease)) / 100n
                : 0n;
            const maxFeePerGas = custom.maxFeePerGas ?? (bufferedBaseFee + maxPriorityFeePerGas);
            const baseAndTip = baseFee + maxPriorityFeePerGas;
            const effectiveGasPrice = maxFeePerGas < baseAndTip ? maxFeePerGas : baseAndTip;
            return { type: 'eip1559', maxFeePerGas, maxPriorityFeePerGas, effectiveGasPrice };
        }

        // Legacy model (known legacy chain, or no base fee reported): a single gas price.
        // A caller-provided maxFeePerGas is honoured as the price when gasPrice is absent,
        // so an EIP-1559 style request is not silently ignored on legacy chains.
        const feeData = await this.getFeeData();
        // gasIncrease only inflates the suggested price when the caller asked
        // for it; the EIP-1559 default must not silently raise legacy gasPrice.
        const applyGasIncrease = (price: bigint): bigint =>
            custom.gasIncrease === undefined ? price : (price * normalizeGasIncrease(custom.gasIncrease)) / 100n;
        const gasPrice = custom.gasPrice ?? custom.maxFeePerGas ??
            (feeData.gasPrice != null ? applyGasIncrease(feeData.gasPrice) : null);
        if (gasPrice != null) {
            return { type: 'legacy', gasPrice, effectiveGasPrice: gasPrice };
        }
        // Last resort for chains that report no base fee but suggest EIP-1559 fields.
        if (feeData.maxFeePerGas != null && feeData.maxPriorityFeePerGas != null) {
            const maxFeePerGas = custom.maxFeePerGas ?? feeData.maxFeePerGas;
            const maxPriorityFeePerGas = custom.maxPriorityFeePerGas ?? await this.getDefaultPriorityFee();
            return { type: 'eip1559', maxFeePerGas, maxPriorityFeePerGas, effectiveGasPrice: maxFeePerGas };
        }
        throw new Error("Failed to resolve gas fees: the network provides neither base fee nor gas price.");
    }

    /**
     * Wait for a receipt, giving up after timeoutMs so a dropped/replaced
     * transaction cannot block the caller forever.
     *
     * A timeout does NOT mean the transaction failed on-chain: it may simply
     * not be mined yet. The transaction is therefore re-checked once (receipt,
     * then transaction) before giving up, and if it is still unknown an explicit
     * error carrying the hash is thrown. An unmined transaction is never
     * reported as a reverted one or as a zero-cost success.
     */
    async waitForReceipt(hash: string, timeoutMs: number = DEFAULT_RECEIPT_TIMEOUT_MS):
        Promise<ethers.TransactionReceipt> {
        if (!hash || !ethers.isHexString(hash)) throw new Error("Invalid transaction hash");
        // Pass the deadline straight to ethers: when it fires, waitForTransaction
        // removes its block listener and rejects with a TIMEOUT error, so no
        // abandoned poller keeps hitting the RPC after this method returns.
        // A transport failure while polling is retried inside the same deadline:
        // waiting only reads state, so re-polling cannot submit anything twice.
        const deadline = Date.now() + timeoutMs;
        let receipt: ethers.TransactionReceipt | null = null;
        for (let attempt = 0; ; attempt++) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            try {
                receipt = await this.#provider.waitForTransaction(hash, 1, remaining);
                break;
            } catch (err) {
                // ethers rejects with code TIMEOUT when its own deadline fires;
                // anything else is a real transport error to surface.
                if ((err as { code?: string })?.code === "TIMEOUT") break;
                if (!isTransportError(err) || Date.now() >= deadline) throw err;
                const backoff = Math.min(500 * Math.pow(2, attempt), 4000);
                await sleep(Math.min(backoff, Math.max(deadline - Date.now(), 0)));
            }
        }
        if (receipt) return receipt;

        // Timed out: re-check once, the receipt may have landed right after the
        // timeout (or the node may still be indexing it). Use the raw RPC so
        // ethers' 250ms receipt cache does not hand back the null that
        // waitForTransaction cached on its last poll.
        const lateReceipt = await this.#getTransactionReceiptUncached(hash);
        if (lateReceipt) return lateReceipt;

        const pendingTx = await stableRetry(() => this.#provider.send("eth_getTransactionByHash", [hash]));
        const detail = pendingTx == null
            ? "the node does not know it (it may have been dropped or replaced)"
            : "it is still pending in the mempool";
        throw new Error(
            `Transaction ${hash} was not confirmed within ${timeoutMs} ms and ${detail}; ` +
            `it may still be included on-chain, so check the explorer before retrying.`
        );
    }

    // eth_getTransactionReceipt bypassing ethers' 250ms request cache. After a
    // waitForTransaction timeout the cached entry is a null receipt, so the
    // public getTransactionReceipt would return that stale null and report a
    // landed transaction as "unknown to the node".
    async #getTransactionReceiptUncached(hash: string): Promise<ethers.TransactionReceipt | null> {
        const params = await this.#provider.send("eth_getTransactionReceipt", [hash]);
        if (params == null) return null;
        // Mirror AbstractProvider#getTransactionReceipt: backfill effectiveGasPrice
        // for backends that did not populate it in old receipts.
        if (params.gasPrice == null && params.effectiveGasPrice == null) {
            const tx = await this.#provider.send("eth_getTransactionByHash", [hash]);
            if (tx == null) throw new Error("report this; could not find tx or effectiveGasPrice");
            params.effectiveGasPrice = tx.gasPrice;
        }
        const network = await this.#provider.getNetwork();
        return this.#provider._wrapTransactionReceipt(params, network);
    }

    async getTransactionResult(hash: string): Promise<UploadResult> {
        const receipt = await this.waitForReceipt(hash);
        return {txCost: calcTxCost(receipt), success: receipt.status === 1};
    }

    // ====================== Public Send API ======================
    /**
     * Sends a single transaction. No locking or manual nonce management:
     * uploads are strictly sequential, so the wallet's automatic nonce
     * handling is always up to date.
     *
     * Populate and sign happen once; broadcasting then re-sends the same signed
     * bytes, so a retry carries the identical hash and nonce and can never put a
     * second transaction on chain. That makes a dropped connection recoverable:
     * when the send result is unknown the hash is queried, and a transaction the
     * node already accepted is returned instead of being reported as a failure.
     */
    async sendTx(tx: ethers.TransactionRequest): Promise<ethers.TransactionResponse> {
        if (!this.#wallet) throw new Error("Private key required to send transactions.");
        const wallet = this.#wallet;
        const populated = await stableRetry(() => wallet.populateTransaction(tx));
        const signed = await wallet.signTransaction(populated);
        const hash = ethers.keccak256(signed);

        let lastError: unknown;
        for (let attempt = 0; attempt <= BROADCAST_RETRY_DELAYS_MS.length; attempt++) {
            try {
                return await this.#provider.broadcastTransaction(signed);
            } catch (err) {
                lastError = err;
                // A connection that broke mid-send may still have delivered the
                // transaction, and so may a "known transaction" style rejection:
                // the hash settles both cases.
                const known = (isTransportError(err) || isAlreadyBroadcast(err))
                    ? await this.#provider.getTransaction(hash).catch(() => null)
                    : null;
                if (known) return known;
                if (!isTransportError(err) || attempt === BROADCAST_RETRY_DELAYS_MS.length) break;
                await sleep(BROADCAST_RETRY_DELAYS_MS[attempt]);
            }
        }
        throw lastError;
    }
}
