import { ethers } from "ethers";
import { calcTxCost } from "./util";
import { stableRetry } from "./retry";
import { UploadResult, GasFeeOptions, ResolvedGasFees, DEFAULT_PRIORITY_FEE_PER_GAS,
    CHAIN_PRIORITY_FEE_FLOOR_PER_GAS, BASE_FEE_MULTIPLIER_NUMERATOR, BASE_FEE_MULTIPLIER_DENOMINATOR,
    LEGACY_GAS_CHAIN_IDS, AVALANCHE_GAS_CHAIN_IDS, AVALANCHE_MIN_BASE_FEE_PER_GAS } from "../param";

/**
 * Upper bound for waiting on a transaction receipt. A transaction that is
 * dropped from the mempool never produces a receipt, so an unbounded wait
 * would hang the caller forever.
 */
const DEFAULT_RECEIPT_TIMEOUT_MS = 5 * 60 * 1000;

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
     *   with a 100 wei fallback for unlisted chains; maxFeePerGas defaults to
     *   1.1 * baseFee + tip (baseFee from the latest block).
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
            const bufferedBaseFee = (baseFee * BASE_FEE_MULTIPLIER_NUMERATOR) / BASE_FEE_MULTIPLIER_DENOMINATOR;
            const maxFeePerGas = custom.maxFeePerGas ?? (bufferedBaseFee + maxPriorityFeePerGas);
            const baseAndTip = baseFee + maxPriorityFeePerGas;
            const effectiveGasPrice = maxFeePerGas < baseAndTip ? maxFeePerGas : baseAndTip;
            return { type: 'eip1559', maxFeePerGas, maxPriorityFeePerGas, effectiveGasPrice };
        }

        // Legacy model (known legacy chain, or no base fee reported): a single gas price.
        // A caller-provided maxFeePerGas is honoured as the price when gasPrice is absent,
        // so an EIP-1559 style request is not silently ignored on legacy chains.
        const feeData = await this.getFeeData();
        const gasPrice = custom.gasPrice ?? custom.maxFeePerGas ?? feeData.gasPrice;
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
     * transaction cannot block the caller forever. Returns null on timeout.
     */
    async waitForReceipt(hash: string, timeoutMs: number = DEFAULT_RECEIPT_TIMEOUT_MS):
        Promise<ethers.TransactionReceipt | null> {
        if (!hash || !ethers.isHexString(hash)) throw new Error("Invalid transaction hash");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), timeoutMs);
        });
        try {
            return await Promise.race([
                stableRetry(() => this.#provider.waitForTransaction(hash)),
                timeout
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    async getTransactionResult(hash: string): Promise<UploadResult> {
        const receipt = await this.waitForReceipt(hash);
        return {txCost: calcTxCost(receipt), success: receipt?.status === 1};
    }

    // ====================== Public Send API ======================
    /**
     * Sends a single transaction. No locking or manual nonce management:
     * uploads are strictly sequential, so the wallet's automatic nonce
     * handling is always up to date.
     *
     * Sending is NOT idempotent: on a timeout the transaction may already be
     * broadcast, so a retry would re-sign and re-broadcast it. Send exactly
     * once and let the error propagate to the caller.
     */
    async sendTx(tx: ethers.TransactionRequest): Promise<ethers.TransactionResponse> {
        if (!this.#wallet) throw new Error("Private key required to send transactions.");
        return await this.#wallet.sendTransaction(tx);
    }
}
