import pLimit from 'p-limit';
import { ethers } from "ethers";
import {
    SDKConfig, EstimateGasRequest, UploadRequest, CostEstimate,
    DownloadCallback, ContentLike, FileBatch,
    ChunkCountResult, ChunkHashResult,
    UploadCallback, UploadResult, GasFeeOptions, ResolvedGasFees,
    FlatDirectoryAbi, FlatDirectoryBytecode, ETHSTORAGE_MAPPING,
    MAX_CHUNKS, toChunkSizeBytes, CONTRACT_MAX_CHUNK_SIZE
} from "./param";
import {
    TxSender,
    isBuffer, isFile,
    stringToHex,
    stableRetry, getContentChunk,
    getUploadInfo, getChunkCounts,
    getChunkHashes,
    computeCalldataChunkBoundaries, EF_RESERVED_BYTES,
} from "./utils";

const defaultDownloadCallback: DownloadCallback = {
    onProgress: () => { },
    onFail: () => { },
    onFinish: () => { }
};

/**
 * Callbacks are declared as Partial, so callers may provide only a subset.
 * Fill the missing ones with no-ops to keep the strict internal type and
 * avoid calling undefined callbacks.
 */
const defaultUploadCallback: UploadCallback = {
    onProgress: () => { },
    onFail: () => { },
    onFinish: () => { }
};

function normalizeUploadCallback(cb?: Partial<UploadCallback>): UploadCallback {
    return { ...defaultUploadCallback, ...cb };
}

function normalizeDownloadCallback(cb?: Partial<DownloadCallback>): DownloadCallback {
    return { ...defaultDownloadCallback, ...cb };
}

export class FlatDirectory {
    // ======================= Private fields =======================
    #ethStorageRpc?: string;
    // Execution-chain endpoint, stored separately so read operations can fall
    // back to it when no dedicated EthStorage RPC is configured.
    #rpc?: string;
    #contractAddr?: string;

    #wallet?: ethers.Wallet;
    #txSender?: TxSender;
    // True when the caller supplied a private key. Used to give a precise
    // error at write time when the key was given without an execution 'rpc'.
    #hasPrivateKey: boolean = false;

    #isLoggingEnabled: boolean = true;

    /**
     * Tail of the per-instance send queue. Nonces are assigned by the node from
     * the pending transaction count, so concurrent sends on the same instance
     * would otherwise be able to pick the same nonce.
     */
    #sendQueue: Promise<unknown> = Promise.resolve();

    /**
     * Private constructor - use create() factory method
     */
    private constructor() {}

    static async create(config: SDKConfig): Promise<FlatDirectory> {
        const flatDirectory = new FlatDirectory();
        await flatDirectory.#initialize(config);
        return flatDirectory;
    }

    // ======================= Public methods =======================
    /**
     * Enable or disable logging
     * @param value - true to enable logging, false to disable
     */
    setLogEnabled(value: boolean) {
        this.#isLoggingEnabled = value;
    }

    /**
     * Deploy a new FlatDirectory contract
     * @returns Contract address if successful, null otherwise
     */
    async deploy(): Promise<string | null> {
        try {
            this.#ensureCanSend();
            const chainId = await this.#txSenderChecked.getChainId();
            const ethStorage = ETHSTORAGE_MAPPING[chainId];
            if (!ethStorage) {
                this.#log(`Deployment failed! No EthStorage contract is configured for chain ${chainId}.`, true);
                return null;
            }
            // Route through TxSender so deploy uses the same chain-class gas fees
            // and retry logic as upload transactions.
            const factory = new ethers.ContractFactory(FlatDirectoryAbi, FlatDirectoryBytecode);
            // @ts-ignore
            const tx = await factory.getDeployTransaction(0, CONTRACT_MAX_CHUNK_SIZE, ethStorage);
            const txResponse = await this.#sendQueued(async () => {
                const resolvedFees = await this.#txSenderChecked.resolveGasFees();
                this.#applyGasFees(tx, resolvedFees);
                return await this.#txSenderChecked.sendTx(tx);
            });
            this.#log(`Deploy transaction sent. Hash: ${txResponse.hash}`);

            const receipt = await this.#txSenderChecked.waitForReceipt(txResponse.hash);
            if (receipt.status === 1 && receipt.contractAddress) {
                this.#contractAddr = receipt.contractAddress;
                this.#log(`Contract deployed successfully. Address: ${this.#contractAddr}`);
                return this.#contractAddr;
            }
            this.#log(`Deployment failed! Transaction reverted (Hash: ${txResponse.hash})`, true);
            return null;
        } catch (e) {
            this.#log(`Deployment failed! ${(e as any).message || e}`, true);
            return null;
        }
    }

    /**
     * Set a file as the default file
     * @param filename - Name of the file to set as default
     * @returns true if successful, false otherwise
     */
    async setDefault(filename: string): Promise<boolean> {
        const hexName = filename ? stringToHex(filename) : "0x";
        try {
            this.#ensureCanSend();
            const fileContract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#walletChecked) as any;
            const txResponse = await this.#sendQueued(async () => {
                const tx = await fileContract["setDefault"].populateTransaction(hexName);
                const resolvedFees = await this.#txSenderChecked.resolveGasFees();
                this.#applyGasFees(tx, resolvedFees);
                return await this.#txSenderChecked.sendTx(tx);
            });
            this.#log(`Setting default file (Key: ${filename}). Transaction sent (Hash: ${txResponse.hash})`);
            const result = await this.#txSenderChecked.getTransactionResult(txResponse.hash);
            return result.success;
        } catch (e) {
            this.#log(`Failed to set default file (Key: ${filename}). ${(e as any).message || e}`, true);
        }
        return false;
    }

    /**
     * Remove a file from the contract
     * @param key - File key to remove
     * @returns true if successful, false otherwise
     */
    async remove(key: string): Promise<boolean> {
        try {
            this.#ensureCanSend();
            const fileContract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#walletChecked) as any;
            const txResponse = await this.#sendQueued(async () => {
                const tx = await fileContract["remove"].populateTransaction(stringToHex(key));
                const resolvedFees = await this.#txSenderChecked.resolveGasFees();
                this.#applyGasFees(tx, resolvedFees);
                return await this.#txSenderChecked.sendTx(tx);
            });
            this.#log(`File removal initiated (Key: ${key}). Hash: ${txResponse.hash}`);
            const result = await this.#txSenderChecked.getTransactionResult(txResponse.hash);
            return result.success;
        } catch (e) {
            this.#log(`Failed to remove file (Key: ${key}). ${(e as any).message || e}`, true);
        }
        return false;
    }

    /**
     * Download a file from the contract
     * @param key - File key to download
     * @param cb - Download callback object (may be partial)
     */
    async download(key: string, cb: Partial<DownloadCallback> = {}): Promise<void> {
        const callback = normalizeDownloadCallback(cb);
        let provider: ethers.JsonRpcProvider | undefined;
        // The callback contract mirrors upload(): onFail (when provided) is
        // always followed by exactly one onFinish, and neither callback's
        // throw may make download() reject. A single `settled` flag guards
        // both so the not-found branch and the catch cannot double-report.
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            try { callback.onFinish(); }
            catch (e) { this.#log(`Download callback onFinish threw: ${(e as any)?.message || e}`, true); }
        };
        const reportFail = (error: unknown) => {
            if (settled) return;
            settled = true;
            try { callback.onFail(error as Error); }
            catch (e) { this.#log(`Download callback onFail threw: ${(e as any)?.message || e}`, true); }
            finally {
                // onFinish is invoked directly rather than through finish(): this
                // branch has already set `settled`, so finish()'s guard would return
                // early and onFail would never be followed by onFinish.
                try { callback.onFinish(); }
                catch (e) { this.#log(`Download callback onFinish threw: ${(e as any)?.message || e}`, true); }
            }
        };
        try {
            const hexName = stringToHex(key);
            provider = new ethers.JsonRpcProvider(this.#readRpcChecked);
            const contract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, provider);

            const result = await getChunkCounts(contract, [key]);
            const totalChunks = result[0].chunkCount;
            if (totalChunks === 0) {
                // Nothing on-chain for this key: report a failure instead of a
                // successful (empty) finish.
                reportFail(new Error(`FlatDirectory: File not found or empty (Key: ${key}).`));
                return;
            }

            await this.#download(contract, hexName, totalChunks, callback);
            finish();
        } catch (err) {
            // #download rejects when any chunk cannot be read, so a partial
            // download never reaches onFinish without going through here.
            reportFail(err);
        } finally {
            // The provider is created per download; release its polling sockets.
            provider?.destroy();
        }
    }

    /**
     * Fetch chunk hashes for multiple files
     * @param keys - Array of file keys
     * @param maxChunks - Maximum number of chunks requested in a single call, defaults to and is capped at MAX_CHUNKS
     * @returns Object mapping file keys to their chunk hashes
     */
    async fetchHashes(keys: string[], maxChunks?: number): Promise<Record<string, string[]>> {
        if (!keys || !Array.isArray(keys)) {
            throw new Error('Invalid keys.');
        }

        // get file chunks (read-only: works without a private key)
        const contract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#readRunner);
        const fileInfos = await getChunkCounts(contract, keys);
        return this.#fetchChunkHashes(fileInfos, maxChunks);
    }

    /**
     * Estimate cost for uploading a file
     * @param request - Upload request details
     * @returns Cost estimation object
     */
    async estimateCost(request: EstimateGasRequest): Promise<CostEstimate> {
        const { key } = request;
        if (!key) {
            throw new Error(`FlatDirectory: Invalid key!`);
        }

        return await this.#estimateCostByCallData(request);
    }

    /**
     * Upload a file to the contract.
     *
     * Failures are reported through `request.callback.onFail` (always followed by
     * `onFinish` carrying the stats accumulated so far); the returned promise
     * resolves instead of rejecting, so callers must detect failure via the
     * callbacks rather than with try/catch.
     * @param request - Upload request details
     */
    async upload(request: UploadRequest): Promise<void> {
        const { key } = request;
        // Callbacks are Partial: fill in no-ops for whatever the caller omitted.
        const callback = normalizeUploadCallback(request.callback);
        if (!key) {
            callback.onFail(new Error(`FlatDirectory: Invalid key!`));
            callback.onFinish(0, 0, 0n);
            return;
        }
        try {
            this.#ensureCanSend();
        } catch (e) {
            callback.onFail(e as Error);
            callback.onFinish(0, 0, 0n);
            return;
        }
        if (!this.#contractAddr) {
            callback.onFail(new Error(`FlatDirectory: FlatDirectory not deployed!`));
            callback.onFinish(0, 0, 0n);
            return;
        }
        if (!this.#wallet) {
            callback.onFail(new Error(`FlatDirectory: Private key is required for this operation.`));
            callback.onFinish(0, 0, 0n);
            return;
        }

        await this.#uploadByCalldata({ ...request, callback }).catch((e) => {
            // #uploadByCalldata reports every failure (including throwing user
            // callbacks) through onFail + onFinish with the stats it
            // accumulated, so this branch is only a safety net for an unexpected
            // throw: the promise must not reject.
            this.#log(`Upload failed! ${(e as any)?.message || e}`, true);
        });
    }


    // -------------------- Private Methods --------------------
    async #initialize(config: SDKConfig): Promise<void> {
        const { privateKey, rpc, address, ethStorageRpc } = config;
        this.#contractAddr = address;
        this.#ethStorageRpc = ethStorageRpc;
        this.#rpc = rpc;
        this.#hasPrivateKey = !!privateKey;

        // A private key without an execution 'rpc' cannot send transactions,
        // but the instance is still useful for reads (download / fetchHashes)
        // when an address + EthStorage RPC are present. The missing-rpc error
        // is deferred to the write entry points (see #ensureCanSend) instead of
        // blocking construction, so a download-only caller with a key is valid.
        if (privateKey && rpc) {
            // normal
            const provider = new ethers.JsonRpcProvider(rpc);
            this.#wallet = new ethers.Wallet(privateKey, provider);
            this.#txSender = new TxSender(rpc, privateKey);
            if (!address) return;
        } else if (!address || (!ethStorageRpc && !rpc)) {
            // check is read-only mode?
            throw new Error("FlatDirectory: Read-only mode requires 'address' and either 'ethStorageRpc' or 'rpc'");
        } else {
            // read-only mode: a keyless sender provides the provider used by
            // read-only calls (estimateCost / fetchHashes); sending is rejected.
            // Prefer 'rpc' (the contract's chain) for fee data when provided.
            const feeRpc = rpc ?? ethStorageRpc;
            if (!feeRpc) throw new Error("FlatDirectory: Read-only mode requires 'ethStorageRpc' or 'rpc'.");
            this.#txSender = new TxSender(feeRpc);
        }
    }

    /**
     * Run a "populate + send" task on the per-instance send queue, so two
     * concurrent writes never fetch the same pending nonce. Waiting for a
     * receipt is deliberately kept outside the queue.
     */
    #sendQueued<T>(task: () => Promise<T>): Promise<T> {
        const run = this.#sendQueue.then(task, task);
        // A failed task must not break the chain for the tasks queued after it.
        this.#sendQueue = run.then(() => undefined, () => undefined);
        return run;
    }

    async #download(
        contract: ethers.Contract,
        hexName: string,
        totalChunks: number,
        cb: DownloadCallback
    ) {
        // Ordered cache + sequential callback
        const downloadedResults = new Map<number, Uint8Array>();
        let nextCallbackStart = 0;
        // Set once a chunk could not be read: pending chunk requests must not
        // report progress after the download has already failed.
        let aborted = false;
        const flushReadyChunks = () => {
            while (!aborted && downloadedResults.has(nextCallbackStart)) {
                const data = downloadedResults.get(nextCallbackStart)!;
                cb.onProgress(nextCallbackStart, totalChunks, data);
                downloadedResults.delete(nextCallbackStart);
                nextCallbackStart++;
            }
        };

        const fetchChunk = (i: number) =>
            stableRetry<[string, boolean]>(() => contract['readChunk'](hexName, i));

        const fetchSingle = async (i: number) => {
            // readChunk returns (bytes, bool); bool === false means the chunk
            // could not be read. Splicing its (empty) payload into the result
            // would silently corrupt the downloaded file, so fail instead.
            const [data, ok] = await fetchChunk(i);
            if (ok !== true) {
                aborted = true;
                throw new Error(`Failed to read chunk ${i} of ${totalChunks}`);
            }
            downloadedResults.set(i, ethers.getBytes(data));
            flushReadyChunks();
        };

        // download task
        let maxConcurrency: number = 6;
        if (typeof process !== 'undefined' && process.versions?.node) {
            try {
                const os = await import('os');
                const cores = os.cpus().length;
                maxConcurrency = Math.max(2, Math.min(20, cores * 2));
            } catch (err) {
                maxConcurrency = 10;
            }
        }
        const limit = pLimit(maxConcurrency);
        const quests = Array.from({ length: totalChunks }, (_, i) =>
            // Once a chunk failed, queued tasks must not start new requests:
            // download() is about to release the provider they would use.
            limit(() => (aborted ? undefined : fetchSingle(i)))
        );

        await Promise.all(quests);
        await new Promise(r => setTimeout(r, 0));
        flushReadyChunks(); // flush any remaining pages
    }

    async #fetchChunkHashes(fileInfos: ChunkCountResult[], maxChunks?: number): Promise<Record<string, string[]>> {
        const allHashes: Record<string, string[]> = {};

        // The on-chain hash query reads every requested chunk's code, so its gas
        // grows linearly with the batch size; a few hundred chunks per call already
        // exceeds common RPC eth_call gas limits. Hard-cap the batch size at
        // MAX_CHUNKS regardless of the caller-provided maxChunks.
        const chunkLimit = Math.min(maxChunks && maxChunks > 0 ? maxChunks : MAX_CHUNKS, MAX_CHUNKS);
        const batchArray: Record<string, number[]>[] = [];
        let currentBatch: Record<string, number[]> = {};
        let currentChunkCount = 0;
        for (const { key, chunkCount } of fileInfos) {
            allHashes[key] = chunkCount === 0 ? [] : new Array(chunkCount);

            for (let i = 0; i < chunkCount; i++) {
                if (!currentBatch[key]) {
                    currentBatch[key] = [];
                }
                currentBatch[key].push(i);
                currentChunkCount++;
                // If the batch reaches the chunk limit, create a task
                if (currentChunkCount === chunkLimit) {
                    batchArray.push(currentBatch);
                    currentBatch = {};
                    currentChunkCount = 0;
                }
            }
        }
        if (Object.keys(currentBatch).length > 0) {
            batchArray.push(currentBatch);
        }

        // request
        if (batchArray.length > 0) {
            const contract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#readRunner);
            // Serial requests: parallel batches can hit rate limits on free RPC endpoints.
            const hashResults: ChunkHashResult[][] = [];
            for (const batch of batchArray) {
                const fileChunksArray: FileBatch[] = Object.keys(batch).map(name => ({
                    name,
                    chunkIds: batch[name]
                }));
                hashResults.push(await getChunkHashes(contract, fileChunksArray));
            }
            // Combine results
            hashResults.flat().forEach(({ name, chunkId, hash }: ChunkHashResult) => {
                allHashes[name][chunkId] = hash;
            });
        }
        return allHashes;
    }

    // estimate cost
    async #estimateCostByCallData(request: EstimateGasRequest): Promise<CostEstimate> {
        let { key, content, chunkHashes, maxFeePerGas: customMaxFee, maxPriorityFeePerGas: customTip, gasPrice: customGasPrice, gasIncrease: customGasIncrease, maxChunkSize, maxChunks } = request;

        // The payload must not exceed the on-chain maxChunkSize, otherwise writeChunkByCalldata reverts.
        if (toChunkSizeBytes(maxChunkSize) > CONTRACT_MAX_CHUNK_SIZE) {
            throw new Error(`FlatDirectory: Chunk size ${maxChunkSize} KB exceeds the on-chain max payload of ${CONTRACT_MAX_CHUNK_SIZE} bytes.`);
        }

        const { chunkDataSize } = this.#calculateCalldataChunkDetails(content, maxChunkSize);
        if (chunkDataSize === -1) {
            throw new Error(`FlatDirectory: Invalid upload content!`);
        }

        // Compute variable chunk boundaries so no chunk starts with the 0xEF
        // magic byte (EIP-3541), which would make CREATE2 revert.
        // The base size is reduced by EF_RESERVED_BYTES so that up to that many
        // bytes can be absorbed into the current chunk without ever exceeding
        // the original chunkDataSize (and thus the contract's maxChunkSize).
        const baseChunkSize = Math.max(1, chunkDataSize - EF_RESERVED_BYTES);
        const boundaries = await computeCalldataChunkBoundaries(content, baseChunkSize, chunkDataSize);
        const calldataChunkCount = boundaries.length;
        // Empty content is rejected by upload(); fail here too, so callers that
        // estimate before uploading fail early instead of getting a 0/0 estimate.
        if (calldataChunkCount === 0) {
            throw new Error(`FlatDirectory: Refusing to upload empty content; the existing file under this key is left untouched.`);
        }

        const hexName = stringToHex(key);
        // Read-only path: works without a private key (provider is the runner).
        const fileContract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#readRunner) as any;
        // Resolve fees with the exact same chain-class logic used when sending,
        // so the estimate matches the real transaction.
        const [{ oldChunkCount, fileMode, cost: storageCost }, resolvedFees] = await Promise.all([
            getUploadInfo(fileContract, hexName),
            this.#txSenderChecked.resolveGasFees({ maxFeePerGas: customMaxFee, maxPriorityFeePerGas: customTip, gasPrice: customGasPrice, gasIncrease: customGasIncrease }),
        ]);
        // On-chain file mode from getUploadInfo(): 0 = file not uploaded yet, 1 = calldata.
        // Calldata is the only supported upload mode; any other value (e.g. blob) is rejected.
        if (fileMode !== 0 && fileMode !== 1) {
            throw new Error(`FlatDirectory: This file does not support calldata upload!`);
        }

        // Only chunks that already exist on-chain can be treated as unchanged.
        const compareChunkCount = Math.min(oldChunkCount, calldataChunkCount);
        if (!chunkHashes) {
            const hashes = await this.#fetchChunkHashes([{ key, chunkCount: compareChunkCount }], maxChunks);
            chunkHashes = hashes[key];
        }

        // Expected price actually charged per gas unit
        // (EIP-1559: min(maxFee, baseFee + tip); legacy: gasPrice).
        const effectiveGasPrice = resolvedFees.effectiveGasPrice;

        let totalGasCost = 0n;

        // Truncating leftover old chunks costs gas as well; include it when the new file is shorter.
        if (calldataChunkCount < oldChunkCount) {
            const truncateGas: bigint = await stableRetry(() => fileContract["truncate"].estimateGas(hexName, calldataChunkCount));
            totalGasCost += effectiveGasPrice * truncateGas;
        }

        // Chunk writes fall into two storage classes with very different gas costs:
        // overwriting an existing slot (i < oldChunkCount) vs appending a new one.
        // The contract only accepts sequential appends, so appends are estimated at the
        // next valid chunkId (oldChunkCount). The last chunk is usually shorter and is
        // always estimated individually.
        let overwriteGasLimit = 0n;
        let appendGasLimit = 0n;
        const estimateChunk = (chunkId: number, hexData: string): Promise<bigint> => stableRetry(
            () => fileContract["writeChunkByCalldata"].estimateGas(hexName, chunkId, hexData)
        );
        for (let i = 0; i < calldataChunkCount; i++) {
            const { start, end } = boundaries[i];
            const chunk = await getContentChunk(content, start, end);

            // not change (only chunks that already exist on-chain can be skipped)
            if (i < compareChunkCount && i < chunkHashes.length &&
                ethers.keccak256(chunk) === chunkHashes[i]) {
                continue;
            }

            const hexData = ethers.hexlify(chunk);
            const isAppend = i >= oldChunkCount;
            const estChunkId = isAppend ? oldChunkCount : i;
            let chunkGas: bigint;
            if (i === calldataChunkCount - 1) {
                chunkGas = await estimateChunk(estChunkId, hexData);
            } else if (isAppend) {
                if (appendGasLimit === 0n) {
                    appendGasLimit = await estimateChunk(estChunkId, hexData);
                }
                chunkGas = appendGasLimit;
            } else {
                if (overwriteGasLimit === 0n) {
                    overwriteGasLimit = await estimateChunk(estChunkId, hexData);
                }
                chunkGas = overwriteGasLimit;
            }
            totalGasCost += effectiveGasPrice * chunkGas;
        }

        // storageCost is the value the contract reports for this file's chunks
        // (getUploadInfo's third return value). writeChunkByCalldata is payable,
        // so it is surfaced to the caller instead of being dropped; the upload
        // path itself does not attach it as msg.value (see #sendCalldataTx).
        return {
            storageCost,
            gasCost: totalGasCost
        }
    }

    // upload
    async #uploadByCalldata(request: UploadRequest): Promise<void> {
        let totalUploadChunks = 0, totalUploadSize = 0;
        let totalCost = 0n;

        let { key, content, chunkHashes, maxFeePerGas, maxPriorityFeePerGas, gasPrice, gasIncrease, maxChunkSize, maxChunks } = request;
        // Normalised here too, so this path is safe when entered directly.
        const callback = normalizeUploadCallback(request.callback);
        const gasFee: GasFeeOptions = { maxFeePerGas, maxPriorityFeePerGas, gasPrice, gasIncrease };

        // Every exit path reports through exactly one of these helpers, so the
        // caller sees a single onFail + onFinish carrying the stats accumulated
        // so far (never a second, zeroed onFinish on top).
        // Callbacks are user code: a throwing callback must neither skip the
        // remaining callback nor come back through the outer catch as a second
        // failure report, so each invocation is isolated and only logged.
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            try {
                callback.onFinish(totalUploadChunks, totalUploadSize, totalCost);
            } catch (callbackError) {
                this.#log(`Upload callback onFinish threw: ${(callbackError as any)?.message || callbackError}`, true);
            }
        };
        const fail = (error: unknown) => {
            if (settled) return;
            settled = true;
            try {
                callback.onFail(error as Error);
            } catch (callbackError) {
                this.#log(`Upload callback onFail threw: ${(callbackError as any)?.message || callbackError}`, true);
            } finally {
                try {
                    callback.onFinish(totalUploadChunks, totalUploadSize, totalCost);
                } catch (callbackError) {
                    this.#log(`Upload callback onFinish threw: ${(callbackError as any)?.message || callbackError}`, true);
                }
            }
        };

        try {
            // The payload must not exceed the on-chain maxChunkSize, otherwise writeChunkByCalldata reverts.
            if (toChunkSizeBytes(maxChunkSize) > CONTRACT_MAX_CHUNK_SIZE) {
                fail(new Error(`FlatDirectory: Chunk size ${maxChunkSize} KB exceeds the on-chain max payload of ${CONTRACT_MAX_CHUNK_SIZE} bytes.`));
                return;
            }

            const { chunkDataSize } = this.#calculateCalldataChunkDetails(content, maxChunkSize);
            if (chunkDataSize === -1) {
                fail(new Error(`FlatDirectory: Invalid upload content!`));
                return;
            }

            // Compute variable chunk boundaries so no chunk starts with the 0xEF
            // magic byte (EIP-3541), which would make CREATE2 revert.
            // The base size is reduced by EF_RESERVED_BYTES so that up to that many
            // bytes can be absorbed into the current chunk without ever exceeding
            // the original chunkDataSize (and thus the contract's maxChunkSize).
            const baseChunkSize = Math.max(1, chunkDataSize - EF_RESERVED_BYTES);
            const boundaries = await computeCalldataChunkBoundaries(content, baseChunkSize, chunkDataSize);
            const calldataChunkCount = boundaries.length;

            // Empty content produces no boundaries. Reject it up front: otherwise the
            // truncate step below would delete the file already stored under this key
            // and the call would still report success.
            if (calldataChunkCount === 0) {
                fail(new Error(`FlatDirectory: Refusing to upload empty content; the existing file under this key is left untouched.`));
                return;
            }

            const hexName = stringToHex(key);
            const fileContract = new ethers.Contract(this.#contractAddrChecked, FlatDirectoryAbi, this.#walletChecked);
            const { oldChunkCount, fileMode } = await getUploadInfo(fileContract, hexName);
            // On-chain file mode from getUploadInfo(): 0 = file not uploaded yet, 1 = calldata.
            // Calldata is the only supported upload mode; any other value (e.g. blob) is rejected.
            if (fileMode !== 0 && fileMode !== 1) {
                fail(new Error(`FlatDirectory: This file does not support calldata upload!`));
                return;
            }

            // Resolve concrete gas fees once, by chain fee model (EIP-1559 classes or
            // legacy gasPrice), so every transaction of this upload uses the same values.
            let resolvedFees: ResolvedGasFees;
            try {
                resolvedFees = await this.#txSenderChecked.resolveGasFees(gasFee);
            } catch (e) {
                fail(e);
                return;
            }

            // check old data
            // Old chunk hashes must be read BEFORE truncating: truncate drops the
            // trailing chunks on-chain. Only the chunks that will be compared need a
            // hash, and a failed query aborts here (before any transaction is sent).
            const compareChunkCount = Math.min(oldChunkCount, calldataChunkCount);
            if (!chunkHashes) {
                const hashes = await this.#fetchChunkHashes([{ key, chunkCount: compareChunkCount }], maxChunks);
                chunkHashes = hashes[key];
            }

            const clearResult = await this.#clearOldFile(fileContract, hexName, calldataChunkCount, oldChunkCount,
                resolvedFees);
            // count tx costs, regardless of success or failure.
            totalCost += clearResult.gasCost;
            if (!clearResult.success) {
                // Surface the underlying reason (e.g. an unconfirmed truncate with its
                // hash) instead of a generic message that hides it.
                fail(clearResult.error
                    ? new Error(`FlatDirectory: Failed to truncate old data! ${clearResult.error.message}`)
                    : new Error(`FlatDirectory: Failed to truncate old data!`));
                return;
            }

            for (let i = 0; i < calldataChunkCount; i++) {
                const { start, end } = boundaries[i];
                const chunk = await getContentChunk(content, start, end);

                // not change (only chunks that already exist on-chain can be skipped)
                if (i < compareChunkCount && i < chunkHashes.length &&
                    ethers.keccak256(chunk) === chunkHashes[i]) {
                    callback.onProgress(i, calldataChunkCount, false);
                    continue;
                }

                // upload (strictly sequential: each chunk transaction is confirmed before the next is sent)
                let uploadResult: UploadResult;
                try {
                    const txResponse = await this.#sendCalldataTx(
                        fileContract, key, hexName, i,
                        chunk, resolvedFees, callback
                    );
                    uploadResult = await this.#txSenderChecked.getTransactionResult(txResponse.hash);
                } catch (e) {
                    // Submission (sent once, never retried) or confirmation (bounded by a
                    // timeout) failed; report the real error with the stats gathered so far.
                    fail(e);
                    return;
                }

                // count tx costs, regardless of success or failure.
                totalCost += uploadResult.txCost.normalGasCost; // gas cost only

                // fail
                if (!uploadResult.success) {
                    fail(new Error("FlatDirectory: Sending transaction failed."));
                    return;
                }
                // success
                callback.onProgress(i, calldataChunkCount, true);
                totalUploadChunks++;
                totalUploadSize += chunk.length;
            }

            finish();
        } catch (e) {
            // Paths not handled inline (getUploadInfo, getContentChunk, a user
            // callback throwing, ...) still report the stats gathered so far,
            // and only once.
            fail(e);
        }
    }

    async #clearOldFile(
        contract: any,
        key: string,
        chunkLength: number,
        oldChunkLength: number,
        resolvedFees: ResolvedGasFees
    ): Promise<{ success: boolean, gasCost: bigint, error?: Error }> {
        if (oldChunkLength <= chunkLength) {
            return { success: true, gasCost: 0n };
        }

        try {
            const txResponse = await this.#sendQueued(async () => {
                const tx = await contract.truncate.populateTransaction(key, chunkLength);
                this.#applyGasFees(tx, resolvedFees);
                return await this.#txSenderChecked.sendTx(tx);
            });
            this.#log(`Truncate transaction sent (Key: ${key}, New length: ${chunkLength}). Hash: ${txResponse.hash}`);

            // Confirmation goes through waitForReceipt, which is bounded by a timeout:
            // a dropped truncate transaction can no longer block the upload forever.
            const result = await this.#txSenderChecked.getTransactionResult(txResponse.hash);
            // Count the truncate transaction's gas like any other upload transaction.
            return { success: result.success, gasCost: result.txCost.normalGasCost };
        } catch (e) {
            this.#log(`Failed to truncate old data for file (Key: ${key}). ${(e as any).message || e}`, true);
            return { success: false, gasCost: 0n, error: e as Error };
        }
    }

    // call data helper
    #calculateCalldataChunkDetails(content: ContentLike, maxChunkSize?: number): { chunkDataSize: number; calldataChunkCount: number } {
        // toChunkSizeBytes() validates the KB value and throws for anything
        // invalid (non-finite / non-integer / below the calldata overhead), so
        // the payload size returned here is always positive.
        const maxChunkSizeBytes = toChunkSizeBytes(maxChunkSize);
        const getChunkInfo = (size: number) => ({
            chunkDataSize: size > maxChunkSizeBytes ? maxChunkSizeBytes : size,
            calldataChunkCount: size > maxChunkSizeBytes ? Math.ceil(size / maxChunkSizeBytes) : 1
        });

        if (isFile(content)) {
            return getChunkInfo(content.size);
        } else if (isBuffer(content)) {
            return getChunkInfo(content.length);
        }
        return { chunkDataSize: -1, calldataChunkCount: 1 };
    }

    async #sendCalldataTx(
        fileContract: any,
        key: string,
        hexName: string,
        chunkId: number,
        chunk: Uint8Array,
        resolvedFees: ResolvedGasFees,
        callback: UploadCallback
    ): Promise<ethers.TransactionResponse> {
        return await this.#sendQueued(async () => {
            const hexData = ethers.hexlify(chunk);
            const tx = await fileContract["writeChunkByCalldata"].populateTransaction(hexName, chunkId, hexData);
            // getUploadInfo() reports a storageCost, but the calldata upload does not
            // require it as msg.value (chunks are paid for by gas only); attaching it
            // per chunk would overpay the full-file amount on every transaction. The
            // value is therefore only surfaced by estimateCost().
            // Pin the resolved fees so every transaction of this upload uses the same values.
            this.#applyGasFees(tx, resolvedFees);

            // send
            const txResponse = await this.#txSenderChecked.sendTx(tx);
            this.#logTransactionHash(key, chunkId, txResponse.hash, callback);
            return txResponse;
        });
    }

    /**
     * Copy resolved gas fees onto a transaction request, by fee model:
     * legacy chains use gasPrice, EIP-1559 chains use max/priority fee fields.
     */
    #applyGasFees(tx: ethers.TransactionRequest, resolvedFees: ResolvedGasFees): void {
        if (resolvedFees.type === 'legacy') {
            tx.gasPrice = resolvedFees.gasPrice;
            return;
        }
        tx.maxFeePerGas = resolvedFees.maxFeePerGas;
        tx.maxPriorityFeePerGas = resolvedFees.maxPriorityFeePerGas;
    }

    #logTransactionHash(key: string, chunkId: number, hash: string, callback: UploadCallback) {
        const primaryMessage = `Transaction hash: ${hash} for chunk ${chunkId}.`;
        const fullMessage = `${primaryMessage} (Key: ${key})`;
        this.#log(fullMessage);

        if (callback?.onTransactionSent) {
            callback.onTransactionSent(hash, chunkId);
        }
    }

    #log(message: string, isError: boolean = false) {
        // Errors are always observable: deploy/setDefault/remove swallow their
        // exceptions and return null/false, so if the disable gate also muted
        // errors a caller who turned logging off would get failures with no
        // reason at all. Info logs remain gated by the flag.
        if (!this.#isLoggingEnabled && !isError) return;
        const prefix = "FlatDirectory: ";
        if (isError) {
            console.error(`${prefix}${message}`);
        } else {
            console.log(`${prefix}${message}`);
        }
    }

    // -------------------- Getters --------------------
    get #contractAddrChecked(): string {
        if (!this.#contractAddr) throw new Error("FlatDirectory: Not deployed!");
        return this.#contractAddr;
    }

    // RPC endpoint for reads: the dedicated EthStorage RPC when present,
    // otherwise the execution-chain 'rpc' (the contract lives on that chain).
    get #readRpcChecked(): string {
        const rpc = this.#ethStorageRpc ?? this.#rpc;
        if (!rpc) throw new Error("FlatDirectory: Either 'ethStorageRpc' or 'rpc' is required to read.");
        return rpc;
    }

    // Enforce that a write-capable instance has the execution 'rpc' needed to
    // send. Construction allows a key without 'rpc' (read-only use), but any
    // write attempt gets a precise error instead of a misleading "Private key
    // required".
    #ensureCanSend(): void {
        if (this.#hasPrivateKey && !this.#rpc) {
            throw new Error("FlatDirectory: 'privateKey' requires 'rpc' to send transactions.");
        }
    }

    get #walletChecked(): ethers.Wallet {
        if (!this.#wallet) throw new Error("FlatDirectory: Private key required.");
        return this.#wallet;
    }

    get #txSenderChecked(): TxSender {
        if (!this.#txSender) throw new Error("FlatDirectory: TxSender not initialized.");
        return this.#txSender;
    }

    /**
     * Runner for read-only calls (eth_call / estimateGas): the wallet when
     * present, otherwise the keyless TxSender's provider, so read-only
     * instances (address + ethStorageRpc only) still work.
     */
    get #readRunner(): ethers.ContractRunner {
        return this.#wallet ?? this.#txSenderChecked.provider;
    }
}
