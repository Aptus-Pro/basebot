export type SwapIntent = {
  kind: "swap";
  chainId: number;
  leaderTxHash: string;
  leaderFrom: string;
  to: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
};

export type TradeIntent = SwapIntent;

export type Quote = {
  source: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  expectedAmountOut: bigint;
  calldata: string;
  to: string;
  value: bigint;
  gasLimit: bigint;
  allowanceTarget?: string;
};

export type ScoredQuote = Quote & {
  score: bigint;
};
