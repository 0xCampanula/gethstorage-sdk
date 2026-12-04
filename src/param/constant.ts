
const MAINNET_CHAIN_ID: number = 1;
const SEPOLIA_CHAIN_ID: number = 11155111;
const QUARKCHAIN_L2_TESTNET_CHAIN_ID: number = 3335;

export const ETHSTORAGE_MAPPING: Record<number, string> = {
    [MAINNET_CHAIN_ID]: '0xf0193d6E8fc186e77b6E63af4151db07524f6a7A',
    [SEPOLIA_CHAIN_ID]: '0xAb3d380A268d088BA21Eb313c1C23F3BEC5cfe93',
    [QUARKCHAIN_L2_TESTNET_CHAIN_ID]: '0x64003adbdf3014f7E38FC6BE752EB047b95da89A',
};

/**
 * On-chain max chunk size passed to the FlatDirectory constructor (uint32 maxChunkSize).
 */
export const CONTRACT_MAX_CHUNK_SIZE: number = (4 * 31 + 3) * 1024 - 4;

/**
 * eth_call consumes gas, so we need to estimate the maximum number of chunks based on a 30 million gas limit.
 * Additionally, we need to reserve a portion of the gas for the cost of the request parameters (which can vary dynamically).
 */
export const MAX_CHUNKS: number = 100;


/**
 * Calldata overhead of a single chunk, i.e. the difference between the chunk size
 * configured by the user and the actual data size carried by the transaction.
 */
export const CALLDATA_CHUNK_OVERHEAD: number = 326;

/**
 * Default size of each data chunk when uploading by calldata, in KB.
 */
export const DEFAULT_MAX_CHUNK_SIZE_KB: number = 64;

/**
 * Default priority fee per gas (tip) for upload transactions on unlisted chains,
 * in wei. This is a static floor, not a node recommendation or a sampled value.
 */
export const DEFAULT_PRIORITY_FEE_PER_GAS: bigint = 125n;

/**
 * Static minimum default priority fee per gas by chain ID, in wei.
 * Values are based on the lowest tips observed in recently included transactions.
 * Manta Pacific uses 2000 wei; every other supported chain uses the default
 * 125 wei. Entries for legacy chains are retained for documentation but are not
 * used by their sender.
 */
export const CHAIN_PRIORITY_FEE_FLOOR_PER_GAS: Readonly<Record<number, bigint>> = {
    1: 125n,          // Ethereum
    11155111: 125n,   // Sepolia
    56: 125n,         // BSC Mainnet (legacy)
    97: 125n,         // BSC Testnet (legacy)
    10: 125n,         // OP Mainnet
    42161: 125n,      // Arbitrum One
    100011: 125n,     // QuarkChain L2
    43114: 125n,      // Avalanche C-Chain
    43113: 125n,      // Avalanche Fuji
    100: 125n,        // Gnosis
    8453: 125n,       // Base
    169: 2000n,       // Manta Pacific
    4326: 125n,       // MegaETH
    5000: 125n,       // Mantle
    59144: 125n,      // Linea
    324: 125n,        // zkSync
    36900: 125n,      // ADI Chain (legacy fallback)
    167000: 125n,     // Taiko
    1027303: 125n,    // Facet
    232: 125n,        // Lens
    1875: 125n,       // Whitechain
    480: 125n,        // World Chain
    2020: 125n,       // Ronin
    1088: 125n,       // Metis
    1868: 125n,       // Soneium
    3344: 125n,       // Pentagon
    1890: 125n,       // Lightlink
    97741: 125n,      // Pepe Unchained
    660279: 125n,     // Xai
    466: 125n,        // AppChain
    550: 125n,        // Towns
    33979: 125n,      // Funki
    1030: 125n,       // Conflux
    1829: 125n,       // PlayBlock
};

/**
 * Default multiplier applied to the latest-block base fee when deriving
 * maxFeePerGas, expressed as a percentage: 120 = 1.2x. The headroom keeps the
 * transaction valid when the base fee rises before it is included.
 */
export const DEFAULT_GAS_INCREASE_PERCENT: number = 120;

/**
 * @deprecated Use {@link DEFAULT_GAS_INCREASE_PERCENT} (base-fee multiplier in
 * percent) instead. Kept as an alias so existing imports keep compiling:
 * 120 / 100 = 1.2x.
 */
export const BASE_FEE_MULTIPLIER_NUMERATOR: bigint = BigInt(DEFAULT_GAS_INCREASE_PERCENT);

/**
 * @deprecated Use {@link DEFAULT_GAS_INCREASE_PERCENT} (base-fee multiplier in
 * percent) instead.
 */
export const BASE_FEE_MULTIPLIER_DENOMINATOR: bigint = 100n;

/**
 * Gas fee model classification by chain.
 *
 * LEGACY_GAS_CHAIN_IDS: chains without an EIP-1559 base fee (legacy single-gasPrice
 * model, price paid in full). BNB Smart Chain mainnet (56) and testnet (97).
 *
 * AVALANCHE_GAS_CHAIN_IDS: Avalanche C-Chain mainnet (43114) and Fuji testnet
 * (43113). EIP-1559 like the default class, but the protocol enforces a minimum
 * base fee of 25 nAVAX.
 * All other chains use the default EIP-1559 mechanism (tip + 1.2x base fee).
 */
export const LEGACY_GAS_CHAIN_IDS: ReadonlySet<number> = new Set([56, 97]);
export const AVALANCHE_GAS_CHAIN_IDS: ReadonlySet<number> = new Set([43114, 43113]);

/**
 * Minimum base fee per gas on Avalanche C-Chain (25 nAVAX), in wei.
 * Used as a floor when deriving the default maxFeePerGas.
 */
export const AVALANCHE_MIN_BASE_FEE_PER_GAS: bigint = 25_000_000_000n;

/**
 * Resolve the chunk size (in bytes) used to slice the content.
 *
 * @param maxChunkSizeKB - Chunk size in whole KB. `undefined` / `null` falls back to
 *   DEFAULT_MAX_CHUNK_SIZE_KB; any other value must be an integer KB whose byte size
 *   exceeds CALLDATA_CHUNK_OVERHEAD (i.e. an integer >= 1), otherwise it throws.
 */
export function toChunkSizeBytes(maxChunkSizeKB?: number | null): number {
    if (maxChunkSizeKB === undefined || maxChunkSizeKB === null) {
        return DEFAULT_MAX_CHUNK_SIZE_KB * 1024 - CALLDATA_CHUNK_OVERHEAD;
    }
    if (!Number.isFinite(maxChunkSizeKB) || !Number.isInteger(maxChunkSizeKB) || maxChunkSizeKB <= 0) {
        throw new Error(
            `Invalid maxChunkSize: expected a positive integer number of KB, got ${maxChunkSizeKB}.`
        );
    }
    const bytes = maxChunkSizeKB * 1024 - CALLDATA_CHUNK_OVERHEAD;
    if (bytes <= 0) {
        // Only reachable with the current overhead for KB values that cannot exist,
        // but kept explicit so the legal range is reported rather than silently clamped.
        throw new Error(
            `Invalid maxChunkSize: ${maxChunkSizeKB} KB does not exceed the ${CALLDATA_CHUNK_OVERHEAD}-byte ` +
            `calldata overhead; use an integer of at least ${Math.ceil(CALLDATA_CHUNK_OVERHEAD / 1024)} KB.`
        );
    }
    return bytes;
}
