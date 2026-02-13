import { getAddress } from "ethers";

/**
 * Known DEX router contracts on Base.
 * Transactions to addresses NOT on this list will be ignored.
 * This prevents copying fake "swaps" from airdrop/dust attacks.
 */
export const KNOWN_DEX_ROUTERS: ReadonlyMap<string, string> = new Map([
    // Uniswap
    ["0x2626664c2603336E57B271c5C0b26F421741e481", "Uniswap V3 SwapRouter02"],
    ["0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD", "Uniswap Universal Router"],
    ["0x198EF79F1F515F02dFE9e3115eD9fC07183f02fC", "Uniswap Universal Router V2"],

    // Aerodrome (largest Base DEX)
    ["0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43", "Aerodrome Router"],
    ["0x6Cb442acF35158D5eDa88fe602571DBe4f4aEd7D", "Aerodrome Universal Router"],

    // SushiSwap
    ["0xFB7eF66a7e61224DD6FcD0D7d9C3be5C8B049b9f", "SushiSwap RouteProcessor3"],

    // BaseSwap
    ["0x327Df1E6de05895d2ab08513aaDD9313Fe505d86", "BaseSwap Router"],

    // Odos
    ["0x19cEeAd7105607Cd444F5ad10dd51356436095a1", "Odos Router V2"],

    // 0x (Exchange Proxy)
    ["0xDef1C0ded9bec7F1a1670819833240f027b25EfF", "0x Exchange Proxy"],

    // 1inch
    ["0x1111111254EEB25477B68fb85Ed929f73A960582", "1inch AggregationRouter V5"],
    ["0x111111125421cA6dc452d289314280a0f8842A65", "1inch AggregationRouter V6"],

    // Paraswap
    ["0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57", "Paraswap Augustus V6"],

    // KyberSwap
    ["0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "KyberSwap MetaAggregationRouter"],

    // Maverick
    ["0x32AED3Bce901DA12ca8489788F3A99fCe1056e14", "Maverick Router"],

    // Balancer
    ["0xBA12222222228d8Ba445958a75a0704d566BF2C8", "Balancer Vault"],

    // WooFi
    ["0x4c4AF8DBc524681930a27b2F1Af5bcC8062E6fB7", "WooFi Router"],
]);

/**
 * Check if a contract address is a known DEX router on Base.
 */
export function isKnownDexRouter(address: string): { known: boolean; name?: string } {
    try {
        const checksummed = getAddress(address);
        const name = KNOWN_DEX_ROUTERS.get(checksummed);
        if (name) return { known: true, name };

        // Also check lowercase (some providers return lowercase)
        for (const [addr, routerName] of KNOWN_DEX_ROUTERS) {
            if (addr.toLowerCase() === address.toLowerCase()) {
                return { known: true, name: routerName };
            }
        }
        return { known: false };
    } catch {
        return { known: false };
    }
}

/**
 * Get all known router addresses (for display in /settings etc.)
 */
export function getKnownRouterNames(): string[] {
    return [...KNOWN_DEX_ROUTERS.values()];
}
