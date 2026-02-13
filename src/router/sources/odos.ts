import { getAddress } from "ethers";
import { Quote } from "../../core/types.js";
import { QuoteRequest, QuoteSource } from "../quoteSource.js";
import { BASE_CHAIN_ID } from "../../core/base.js";

type OdosQuoteResponse = {
  pathId: string;
  outAmounts?: string[];
  outputTokens?: Array<{ tokenAddress: string; amount?: string }>;
  gasEstimate?: number;
};

type OdosAssembleResponse = {
  transaction?: {
    to: string;
    data: string;
    value: string;
    gas?: string | number;
  };
};

function getOdosBaseUrl(): string {
  return process.env.ODOS_API_URL?.trim() || "https://api.odos.xyz";
}

export function createOdosQuoteSource(): QuoteSource {
  return {
    id: "odos",
    getQuote: async (req: QuoteRequest): Promise<Quote> => {
      if (req.intent.kind !== "swap") throw new Error("Unsupported intent kind");

      const quoteRes = await fetch(new URL("/sor/quote/v2", getOdosBaseUrl()), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chainId: BASE_CHAIN_ID,
          inputTokens: [
            {
              tokenAddress: getAddress(req.intent.tokenIn),
              amount: req.intent.amountIn.toString(),
            },
          ],
          outputTokens: [
            {
              tokenAddress: getAddress(req.intent.tokenOut),
              proportion: 1,
            },
          ],
          userAddr: getAddress(req.takerAddress),
          slippageLimitPercent: req.slippageBps / 100,
        }),
      });

      if (!quoteRes.ok) {
        const body = await quoteRes.text().catch(() => "");
        throw new Error(`Odos quote failed: ${quoteRes.status} ${body}`);
      }

      const quoteJson = (await quoteRes.json()) as OdosQuoteResponse;
      if (!quoteJson.pathId) throw new Error("Odos quote missing pathId");

      const assembleRes = await fetch(new URL("/sor/assemble", getOdosBaseUrl()), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userAddr: getAddress(req.takerAddress),
          pathId: quoteJson.pathId,
        }),
      });

      if (!assembleRes.ok) {
        const body = await assembleRes.text().catch(() => "");
        throw new Error(`Odos assemble failed: ${assembleRes.status} ${body}`);
      }

      const assembleJson = (await assembleRes.json()) as OdosAssembleResponse;
      const tx = assembleJson.transaction;
      if (!tx?.to || !tx?.data) throw new Error("Odos assemble missing transaction");

      const expectedAmountOutRaw =
        quoteJson.outAmounts?.[0] ??
        quoteJson.outputTokens?.[0]?.amount ??
        (() => {
          throw new Error("Odos quote missing expected output amount");
        })();

      const gasLimitRaw = tx.gas ?? quoteJson.gasEstimate ?? 350_000;

      return {
        source: "odos",
        tokenIn: getAddress(req.intent.tokenIn),
        tokenOut: getAddress(req.intent.tokenOut),
        amountIn: req.intent.amountIn,
        expectedAmountOut: BigInt(expectedAmountOutRaw),
        calldata: tx.data,
        to: getAddress(tx.to),
        value: BigInt(tx.value ?? "0"),
        gasLimit: BigInt(typeof gasLimitRaw === "number" ? Math.ceil(gasLimitRaw) : gasLimitRaw),
      };
    },
  };
}

