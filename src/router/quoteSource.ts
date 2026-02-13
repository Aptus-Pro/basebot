import { Quote, TradeIntent } from "../core/types.js";

export type QuoteRequest = {
  intent: TradeIntent;
  slippageBps: number;
  takerAddress: string;
};

export type QuoteSource = {
  id: string;
  getQuote: (req: QuoteRequest) => Promise<Quote>;
};

