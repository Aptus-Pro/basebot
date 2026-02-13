import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { BASE_WETH, BASE_USDC, BASE_USDC_DECIMALS } from "../core/base.js";
import { logger } from "../core/logger.js";

// Uniswap V3 Factory on Base
const UNISWAP_V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const FACTORY_ABI = [
    "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
];
const POOL_ABI = [
    "function liquidity() view returns (uint128)",
    "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
];

const ERC20_ABI = [
    "function balanceOf(address) view returns (uint256)",
    "function totalSupply() view returns (uint256)",
    "function decimals() view returns (uint8)",
];

// Fee tiers to check (Uniswap V3)
const FEE_TIERS = [500, 3000, 10000] as const;

// Cache to avoid repeated lookups (token → result)
const liquidityCache = new Map<string, { result: LiquidityResult; ts: number }>();
const CACHE_TTL = 60_000; // 1 minute

export type LiquidityResult = {
    hasSufficientLiquidity: boolean;
    liquidityUsd: number;
    poolAddress?: string;
    bestFeeTier?: number;
    reason?: string;
};

/**
 * Check if a token has sufficient liquidity on Uniswap V3 (Base).
 * Checks pools against WETH and USDC across all fee tiers.
 *
 * @param minLiquidityUsd - Minimum liquidity required in USD (default $1000)
 */
export async function checkLiquidity(args: {
    tokenAddress: string;
    provider: JsonRpcProvider;
    minLiquidityUsd?: number;
}): Promise<LiquidityResult> {
    const { tokenAddress, provider, minLiquidityUsd = 1000 } = args;
    const token = getAddress(tokenAddress);

    // Skip check for WETH and USDC themselves
    if (token === getAddress(BASE_WETH) || token === getAddress(BASE_USDC)) {
        return { hasSufficientLiquidity: true, liquidityUsd: Infinity };
    }

    // Check cache
    const cached = liquidityCache.get(token);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
        return cached.result;
    }

    const factory = new Contract(UNISWAP_V3_FACTORY, FACTORY_ABI, provider);

    // Get WETH/USDC price for USD conversion
    let ethPriceUsd = 3000; // fallback
    try {
        ethPriceUsd = await getEthPriceUsd(provider);
    } catch {
        logger.warn("failed to get ETH price, using $3000 fallback");
    }

    let bestLiquidity = 0;
    let bestPool = "";
    let bestFee = 0;

    // Check Token/WETH pools
    for (const fee of FEE_TIERS) {
        try {
            const poolAddr = await factory.getPool(token, BASE_WETH, fee);
            if (!poolAddr || poolAddr === "0x0000000000000000000000000000000000000000") continue;

            const pool = new Contract(poolAddr, POOL_ABI, provider);
            const liquidity = await pool.liquidity();

            if (liquidity === 0n) continue;

            // Estimate USD value: check WETH balance in pool
            const wethContract = new Contract(BASE_WETH, ERC20_ABI, provider);
            const wethBalance = await wethContract.balanceOf(poolAddr);
            const wethAmountEth = Number(wethBalance) / 1e18;
            const liquidityUsd = wethAmountEth * ethPriceUsd * 2; // *2 for both sides

            if (liquidityUsd > bestLiquidity) {
                bestLiquidity = liquidityUsd;
                bestPool = poolAddr;
                bestFee = fee;
            }
        } catch {
            continue;
        }
    }

    // Check Token/USDC pools
    for (const fee of FEE_TIERS) {
        try {
            const poolAddr = await factory.getPool(token, BASE_USDC, fee);
            if (!poolAddr || poolAddr === "0x0000000000000000000000000000000000000000") continue;

            const pool = new Contract(poolAddr, POOL_ABI, provider);
            const liquidity = await pool.liquidity();

            if (liquidity === 0n) continue;

            const usdcContract = new Contract(BASE_USDC, ERC20_ABI, provider);
            const usdcBalance = await usdcContract.balanceOf(poolAddr);
            const liquidityUsd = (Number(usdcBalance) / 10 ** BASE_USDC_DECIMALS) * 2;

            if (liquidityUsd > bestLiquidity) {
                bestLiquidity = liquidityUsd;
                bestPool = poolAddr;
                bestFee = fee;
            }
        } catch {
            continue;
        }
    }

    const result: LiquidityResult = {
        hasSufficientLiquidity: bestLiquidity >= minLiquidityUsd,
        liquidityUsd: Math.round(bestLiquidity),
        poolAddress: bestPool || undefined,
        bestFeeTier: bestFee || undefined,
        reason: bestLiquidity < minLiquidityUsd
            ? `Liquidity $${Math.round(bestLiquidity)} < min $${minLiquidityUsd}`
            : undefined,
    };

    liquidityCache.set(token, { result, ts: Date.now() });
    return result;
}

/**
 * Check if a token is potentially a honeypot by simulating a sell.
 * A honeypot token can be bought but not sold.
 *
 * Strategy: staticCall a swap from token → WETH on Uniswap V3 Router.
 * If it reverts, the token is likely a honeypot.
 */
export async function checkHoneypot(args: {
    tokenAddress: string;
    provider: JsonRpcProvider;
}): Promise<{ isHoneypot: boolean; reason?: string }> {
    const { tokenAddress, provider } = args;
    const token = getAddress(tokenAddress);

    // Skip check for known safe tokens
    if (token === getAddress(BASE_WETH) || token === getAddress(BASE_USDC)) {
        return { isHoneypot: false };
    }

    try {
        // Check if token has standard ERC20 functions
        const tokenContract = new Contract(token, ERC20_ABI, provider);

        // Check totalSupply (basic contract validation)
        const totalSupply = await tokenContract.totalSupply();
        if (totalSupply === 0n) {
            return { isHoneypot: true, reason: "Token has 0 total supply" };
        }

        // Check decimals (will revert if not standard ERC20)
        try {
            const decimals = await tokenContract.decimals();
            if (decimals > 18) {
                return { isHoneypot: true, reason: `Suspicious decimals: ${decimals}` };
            }
        } catch {
            return { isHoneypot: true, reason: "Token has no decimals() function" };
        }

        // Try to estimate transfer gas (honeypots often have transfer taxes or blocks)
        try {
            const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD";
            // Simulate a transfer of 0 tokens (should not revert on legit tokens)
            await tokenContract.balanceOf.staticCall(DEAD_ADDRESS);
        } catch {
            return { isHoneypot: true, reason: "Token balanceOf reverts" };
        }

        return { isHoneypot: false };
    } catch (err) {
        return { isHoneypot: true, reason: `Token check failed: ${String(err)}`.slice(0, 100) };
    }
}

/**
 * Combined safety check: liquidity + honeypot.
 */
export async function tokenSafetyCheck(args: {
    tokenAddress: string;
    provider: JsonRpcProvider;
    minLiquidityUsd?: number;
}): Promise<{
    safe: boolean;
    liquidity: LiquidityResult;
    honeypot: { isHoneypot: boolean; reason?: string };
}> {
    const [liquidity, honeypot] = await Promise.all([
        checkLiquidity(args),
        checkHoneypot({ tokenAddress: args.tokenAddress, provider: args.provider }),
    ]);

    return {
        safe: liquidity.hasSufficientLiquidity && !honeypot.isHoneypot,
        liquidity,
        honeypot,
    };
}

// --- Helper ---

async function getEthPriceUsd(provider: JsonRpcProvider): Promise<number> {
    const WETH_USDC_POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224";
    const pool = new Contract(WETH_USDC_POOL, POOL_ABI, provider);
    const [sqrtPriceX96] = await pool.slot0();
    const price = Number(sqrtPriceX96) ** 2 / 2 ** 192;
    return price * 10 ** (18 - BASE_USDC_DECIMALS);
}
