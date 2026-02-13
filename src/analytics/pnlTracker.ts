import { logger } from "../core/logger.js";

export type TradeRecord = {
    ts: string;
    leaderTxHash: string;
    followerTxHash: string;
    tokenIn: string;
    tokenOut: string;
    amountIn: string;
    /** Estimated PnL in USD (if available) */
    pnlUsd?: number;
};

export type PnlSummary = {
    totalTrades: number;
    wins: number;
    losses: number;
    totalPnlUsd: number;
    todayPnlUsd: number;
    weekPnlUsd: number;
    avgWinUsd: number;
    avgLossUsd: number;
    winRate: number;
    // Formatted strings
    totalPnlFormatted: string;
    todayPnlFormatted: string;
    weekPnlFormatted: string;
    winRateFormatted: string;
    avgWinFormatted: string;
    avgLossFormatted: string;
};

function formatUsd(value: number): string {
    const sign = value >= 0 ? "+" : "";
    return `${sign}$${value.toFixed(2)}`;
}

/**
 * Tracks per-trade PnL and provides analytics.
 * Trades are recorded in-memory with optional persistence.
 */
export class PnlTracker {
    private readonly trades: TradeRecord[] = [];

    /** Record a completed trade */
    recordTrade(trade: TradeRecord): void {
        this.trades.push(trade);
        logger.info(
            {
                txHash: trade.followerTxHash,
                pnlUsd: trade.pnlUsd,
                tokenIn: trade.tokenIn,
                tokenOut: trade.tokenOut,
            },
            "trade recorded for PnL",
        );
    }

    /** Record trade with estimated PnL */
    recordSimpleTrade(args: {
        leaderTxHash: string;
        followerTxHash: string;
        pnlUsd?: number;
    }): void {
        this.trades.push({
            ts: new Date().toISOString(),
            leaderTxHash: args.leaderTxHash,
            followerTxHash: args.followerTxHash,
            tokenIn: "",
            tokenOut: "",
            amountIn: "0",
            pnlUsd: args.pnlUsd,
        });
    }

    getSummary(): PnlSummary {
        const now = Date.now();
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const weekAgo = now - 7 * 24 * 60 * 60 * 1000;

        const tradesWithPnl = this.trades.filter((t) => t.pnlUsd !== undefined);
        const wins = tradesWithPnl.filter((t) => (t.pnlUsd ?? 0) > 0);
        const losses = tradesWithPnl.filter((t) => (t.pnlUsd ?? 0) < 0);

        const totalPnlUsd = tradesWithPnl.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0);

        const todayTrades = tradesWithPnl.filter((t) => new Date(t.ts).getTime() >= todayStart.getTime());
        const todayPnlUsd = todayTrades.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0);

        const weekTrades = tradesWithPnl.filter((t) => new Date(t.ts).getTime() >= weekAgo);
        const weekPnlUsd = weekTrades.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0);

        const avgWinUsd = wins.length > 0
            ? wins.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0) / wins.length
            : 0;
        const avgLossUsd = losses.length > 0
            ? losses.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0) / losses.length
            : 0;

        const winRate = tradesWithPnl.length > 0
            ? wins.length / tradesWithPnl.length
            : 0;

        return {
            totalTrades: this.trades.length,
            wins: wins.length,
            losses: losses.length,
            totalPnlUsd,
            todayPnlUsd,
            weekPnlUsd,
            avgWinUsd,
            avgLossUsd,
            winRate,
            totalPnlFormatted: formatUsd(totalPnlUsd),
            todayPnlFormatted: formatUsd(todayPnlUsd),
            weekPnlFormatted: formatUsd(weekPnlUsd),
            winRateFormatted: `${(winRate * 100).toFixed(1)}%`,
            avgWinFormatted: formatUsd(avgWinUsd),
            avgLossFormatted: formatUsd(avgLossUsd),
        };
    }

    /** Get total trades count */
    get count(): number {
        return this.trades.length;
    }
}
