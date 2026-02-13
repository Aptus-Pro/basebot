import { logger } from "../core/logger.js";
import { Alerter } from "../core/alerter.js";

export type CircuitBreakerConfig = {
    dailyLossLimitUsd: number;
    maxTradesPerHour: number;
};

type TradeRecord = {
    ts: number;
    pnlUsd: number;
};

/**
 * Circuit breaker that tracks losses and trade frequency.
 * When limits are exceeded, it pauses trading and alerts.
 */
export class CircuitBreaker {
    private readonly config: CircuitBreakerConfig;
    private readonly alerter: Alerter;
    private readonly trades: TradeRecord[] = [];
    private paused = false;
    private pauseReason = "";

    constructor(config: CircuitBreakerConfig, alerter: Alerter) {
        this.config = config;
        this.alerter = alerter;
    }

    get isPaused(): boolean {
        return this.paused;
    }

    get reason(): string {
        return this.pauseReason;
    }

    /** Check if a new trade is allowed right now */
    canTrade(): { allowed: boolean; reason?: string } {
        if (this.paused) {
            return { allowed: false, reason: `circuit breaker: ${this.pauseReason}` };
        }

        // Check hourly rate limit
        const oneHourAgo = Date.now() - 60 * 60 * 1000;
        const recentTrades = this.trades.filter((t) => t.ts > oneHourAgo);
        if (recentTrades.length >= this.config.maxTradesPerHour) {
            return { allowed: false, reason: `max ${this.config.maxTradesPerHour} trades/hour exceeded (${recentTrades.length})` };
        }

        return { allowed: true };
    }

    /** Record a completed trade with its PnL (negative = loss) */
    async recordTrade(pnlUsd: number): Promise<void> {
        this.trades.push({ ts: Date.now(), pnlUsd });

        // Prune old records (keep 24h)
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        while (this.trades.length > 0 && this.trades[0].ts < cutoff) {
            this.trades.shift();
        }

        // Check daily loss
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const dailyPnl = this.trades
            .filter((t) => t.ts >= todayStart.getTime())
            .reduce((sum, t) => sum + t.pnlUsd, 0);

        if (dailyPnl < -this.config.dailyLossLimitUsd) {
            this.paused = true;
            this.pauseReason = `daily loss $${Math.abs(dailyPnl).toFixed(2)} > limit $${this.config.dailyLossLimitUsd}`;
            logger.error({ dailyPnl, limit: this.config.dailyLossLimitUsd }, "circuit breaker TRIPPED");
            await this.alerter.send(
                "critical",
                `Circuit Breaker TRIPPED!\nDaily PnL: $${dailyPnl.toFixed(2)}\nLimit: -$${this.config.dailyLossLimitUsd}\nTrading paused.`,
            );
        }
    }

    /** Manually resume trading (e.g. via Telegram command) */
    resume(): void {
        this.paused = false;
        this.pauseReason = "";
        logger.info("circuit breaker resumed");
    }

    /** Record a trade without PnL (just for rate limiting) */
    recordTradeAttempt(): void {
        this.trades.push({ ts: Date.now(), pnlUsd: 0 });
    }
}
