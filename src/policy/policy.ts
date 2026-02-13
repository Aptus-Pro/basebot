import { Contract, JsonRpcProvider, getAddress, parseUnits } from "ethers";
import { AppConfig } from "../core/config.js";
import { BASE_USDC, BASE_WETH, BASE_USDC_DECIMALS } from "../core/base.js";
import { TradeIntent } from "../core/types.js";
import { logger } from "../core/logger.js";
import { tokenSafetyCheck } from "./tokenSafety.js";

export type PolicyDecision =
  | { decision: "skip"; reason: string }
  | { decision: "copy"; amountIn: bigint };

function inList(addr: string, list: string[]): boolean {
  const needle = getAddress(addr);
  return list.some((a) => getAddress(a) === needle);
}

function ratioToPpm(ratio: number): bigint {
  const ppm = Math.floor(ratio * 1_000_000);
  if (!Number.isFinite(ppm) || ppm <= 0) throw new Error("Invalid copy ratio");
  return BigInt(ppm);
}

/**
 * Get approximate USD value of a token amount using on-chain WETH/USDC price.
 */
async function estimateUsdValue(
  provider: JsonRpcProvider,
  tokenAddress: string,
  amount: bigint,
): Promise<number | undefined> {
  const token = getAddress(tokenAddress);
  const usdc = getAddress(BASE_USDC);
  const weth = getAddress(BASE_WETH);

  if (token === usdc) {
    return Number(amount) / 10 ** BASE_USDC_DECIMALS;
  }

  if (token === weth) {
    try {
      const WETH_USDC_POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224";
      const poolAbi = ["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"];
      const pool = new Contract(WETH_USDC_POOL, poolAbi, provider);
      const [sqrtPriceX96] = await pool.slot0();
      const price = Number(sqrtPriceX96) ** 2 / 2 ** 192;
      const ethPriceUsd = price * 10 ** (18 - BASE_USDC_DECIMALS);
      const ethAmount = Number(amount) / 10 ** 18;
      return ethAmount * ethPriceUsd;
    } catch (err) {
      logger.warn({ err }, "failed to get WETH price");
      return undefined;
    }
  }

  return undefined;
}

export async function decideCopy(
  config: AppConfig,
  intent: TradeIntent,
  provider: JsonRpcProvider,
): Promise<PolicyDecision> {
  if (intent.kind !== "swap") return { decision: "skip", reason: "unsupported intent" };

  if (config.tokenDenylist) {
    if (inList(intent.tokenIn, config.tokenDenylist) || inList(intent.tokenOut, config.tokenDenylist)) {
      return { decision: "skip", reason: "token denylist" };
    }
  }

  if (config.tokenAllowlist) {
    if (!inList(intent.tokenIn, config.tokenAllowlist) || !inList(intent.tokenOut, config.tokenAllowlist)) {
      return { decision: "skip", reason: "token not in allowlist" };
    }
  }

  const ppm = ratioToPpm(config.copyRatio);
  const amountIn = (intent.amountIn * ppm) / 1_000_000n;
  if (amountIn <= 0n) return { decision: "skip", reason: "amount too small" };

  // USD cap for ALL tokens
  const usdValue = await estimateUsdValue(provider, intent.tokenIn, amountIn);
  if (usdValue !== undefined) {
    if (usdValue > config.maxTradeUsd) {
      return {
        decision: "skip",
        reason: `max trade USD exceeded: $${usdValue.toFixed(2)} > $${config.maxTradeUsd}`,
      };
    }
    logger.debug({ tokenIn: intent.tokenIn, usdValue: usdValue.toFixed(2) }, "trade USD value");
  } else {
    logger.warn({ tokenIn: intent.tokenIn }, "unable to estimate USD value, skipping for safety");
    return { decision: "skip", reason: "unable to estimate USD value (unknown token)" };
  }

  // --- Token Safety: Liquidity + Honeypot Check on OUTPUT token ---
  const minLiquidityUsd = Number(process.env.MIN_LIQUIDITY_USD ?? "1000");
  try {
    const safety = await tokenSafetyCheck({
      tokenAddress: intent.tokenOut,
      provider,
      minLiquidityUsd,
    });

    if (safety.honeypot.isHoneypot) {
      logger.warn({ tokenOut: intent.tokenOut, reason: safety.honeypot.reason }, "honeypot detected");
      return { decision: "skip", reason: `honeypot detected: ${safety.honeypot.reason}` };
    }

    if (!safety.liquidity.hasSufficientLiquidity) {
      logger.warn(
        { tokenOut: intent.tokenOut, liquidity: safety.liquidity.liquidityUsd, min: minLiquidityUsd },
        "insufficient liquidity",
      );
      return {
        decision: "skip",
        reason: `insufficient liquidity: $${safety.liquidity.liquidityUsd} < $${minLiquidityUsd}`,
      };
    }

    logger.info(
      { tokenOut: intent.tokenOut, liquidity: `$${safety.liquidity.liquidityUsd}`, pool: safety.liquidity.poolAddress },
      "token safety check passed",
    );
  } catch (err) {
    logger.warn({ err, tokenOut: intent.tokenOut }, "token safety check failed, skipping for safety");
    return { decision: "skip", reason: "token safety check failed" };
  }

  return { decision: "copy", amountIn };
}
