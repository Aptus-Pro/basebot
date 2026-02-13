import { getAddress } from "ethers";
import { Quote } from "../../core/types.js";
import { QuoteRequest, QuoteSource } from "../quoteSource.js";

type ZeroXQuoteResponse = {
  to: string;
  data: string;
  value: string;
  buyAmount: string;
  sellAmount: string;
  estimatedGas: string | number;
  allowanceTarget?: string;
};

function getZeroXBaseUrl(): string {
  return process.env.ZEROX_API_URL?.trim() || "https://base.api.0x.org";
}

function getZeroXHeaders(): Record<string, string> {
  const apiKey = process.env.ZEROX_API_KEY?.trim();
  return apiKey ? { "0x-api-key": apiKey } : {};
}

export function createZeroXQuoteSource(): QuoteSource {
  return {
    id: "0x",
    getQuote: async (req: QuoteRequest): Promise<Quote> => {
      if (req.intent.kind !== "swap") throw new Error("Unsupported intent kind");

      const url = new URL("/swap/v1/quote", getZeroXBaseUrl());
      url.searchParams.set("sellToken", req.intent.tokenIn);
      url.searchParams.set("buyToken", req.intent.tokenOut);
      url.searchParams.set("sellAmount", req.intent.amountIn.toString());
      url.searchParams.set("takerAddress", req.takerAddress);
      url.searchParams.set("slippagePercentage", (req.slippageBps / 10_000).toString());

      const res = await fetch(url, { headers: getZeroXHeaders() });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`0x quote failed: ${res.status} ${body}`);
      }

      const json = (await res.json()) as ZeroXQuoteResponse;
      const to = getAddress(json.to);
      const value = BigInt(json.value);
      const expectedAmountOut = BigInt(json.buyAmount);
      const gasLimit = BigInt(
        typeof json.estimatedGas === "number" ? Math.ceil(json.estimatedGas) : json.estimatedGas,
      );

      return {
        source: "0x",
        tokenIn: getAddress(req.intent.tokenIn),
        tokenOut: getAddress(req.intent.tokenOut),
        amountIn: req.intent.amountIn,
        expectedAmountOut,
        calldata: json.data,
        to,
        value,
        gasLimit,
        allowanceTarget: json.allowanceTarget ? getAddress(json.allowanceTarget) : undefined,
      };
    },
  };
}
