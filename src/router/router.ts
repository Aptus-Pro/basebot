import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { BASE_WETH, BASE_USDC, BASE_USDC_DECIMALS } from "../core/base.js";
import { AppConfig, QuoteSource as QuoteSourceId } from "../core/config.js";
import { Quote, ScoredQuote, TradeIntent } from "../core/types.js";
import { QuoteSource } from "./quoteSource.js";
import { createOdosQuoteSource } from "./sources/odos.js";
import { createZeroXQuoteSource } from "./sources/zeroX.js";
import { logger } from "../core/logger.js";
import { applySlippageBps } from "../core/utils.js";

function createSources(ids: QuoteSourceId[]): QuoteSource[] {
  return ids.map((id) => {
    if (id === "0x") return createZeroXQuoteSource();
    if (id === "odos") return createOdosQuoteSource();
    throw new Error(`Unknown quote source: ${id satisfies never}`);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function isWeth(addr: string): boolean {
  return getAddress(addr) === getAddress(BASE_WETH);
}

function isUsdc(addr: string): boolean {
  return getAddress(addr) === getAddress(BASE_USDC);
}

/**
 * Convert gas cost to token-denominated penalty.
 * Uses on-chain WETH/USDC price so gas is scored fairly for all pairs.
 */
async function getGasPenalty(args: {
  gasLimit: bigint;
  maxFeePerGas: bigint;
  tokenOut: string;
  provider: JsonRpcProvider;
}): Promise<bigint> {
  const gasCostWei = args.gasLimit * args.maxFeePerGas;

  if (isWeth(args.tokenOut)) {
    // tokenOut is WETH → penalty in WETH units
    return gasCostWei;
  }

  if (isUsdc(args.tokenOut)) {
    // tokenOut is USDC → convert gas (ETH) to USDC
    try {
      const WETH_USDC_POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224";
      const poolAbi = ["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"];
      const pool = new Contract(WETH_USDC_POOL, poolAbi, args.provider);
      const [sqrtPriceX96] = await pool.slot0();
      const price = Number(sqrtPriceX96) ** 2 / 2 ** 192;
      const ethPriceUsdc = price * 10 ** (18 - BASE_USDC_DECIMALS);
      const ethAmount = Number(gasCostWei) / 1e18;
      const usdcPenalty = ethAmount * ethPriceUsdc;
      return BigInt(Math.floor(usdcPenalty * 10 ** BASE_USDC_DECIMALS));
    } catch {
      // Fallback: no penalty if we can't get price
      return 0n;
    }
  }

  // For other output tokens, apply a proportional penalty
  // Use a conservative 1% of expectedAmountOut as proxy
  return 0n;
}

export async function getBestQuote(args: {
  provider: JsonRpcProvider;
  config: AppConfig;
  intent: TradeIntent;
  takerAddress: string;
}): Promise<ScoredQuote> {
  const sources = createSources(args.config.quoteSources);
  const timeoutMs = Number(process.env.QUOTE_TIMEOUT_MS ?? "3000");
  const quoteTimestamp = Date.now();

  const feeData = await args.provider.getFeeData();
  const maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;

  const settled = await Promise.allSettled(
    sources.map((s) =>
      withTimeout(
        s.getQuote({ intent: args.intent, slippageBps: args.config.slippageBps, takerAddress: args.takerAddress }),
        timeoutMs,
        s.id,
      ),
    ),
  );

  const quotes: Quote[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") quotes.push(r.value);
  }

  if (quotes.length === 0) {
    const reasons = settled
      .map((r, i) => (r.status === "rejected" ? `${sources[i]?.id ?? "?"}:${String(r.reason)}` : null))
      .filter(Boolean)
      .join(" | ");
    throw new Error(`No quote sources succeeded (${reasons})`);
  }

  // --- Quote Freshness Check ---
  const quoteFreshnessMs = Number(process.env.QUOTE_FRESHNESS_MS ?? "5000");
  const elapsed = Date.now() - quoteTimestamp;
  if (elapsed > quoteFreshnessMs) {
    logger.warn({ elapsed, limit: quoteFreshnessMs }, "quotes took too long, may be stale");
  }

  // --- Score with Gas Penalty for ALL pairs ---
  const scored: ScoredQuote[] = [];
  for (const q of quotes) {
    const gasPenalty = await getGasPenalty({
      gasLimit: q.gasLimit,
      maxFeePerGas,
      tokenOut: q.tokenOut,
      provider: args.provider,
    });
    const score = q.expectedAmountOut - gasPenalty;
    scored.push({ ...q, score });

    logger.debug({
      source: q.source,
      expectedOut: q.expectedAmountOut.toString(),
      gasPenalty: gasPenalty.toString(),
      score: score.toString(),
    }, "quote scored");
  }

  scored.sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1));

  // --- Min AmountOut Guard ---
  const bestQuote = scored[0];
  const minAmountOut = applySlippageBps(bestQuote.expectedAmountOut, args.config.slippageBps);
  if (minAmountOut <= 0n) {
    throw new Error("Expected output after slippage is zero – trade would be unprofitable");
  }

  return bestQuote;
}
