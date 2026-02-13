import { JsonRpcProvider, WebSocketProvider } from "ethers";
import { logger } from "../core/logger.js";

export type ProviderRole = "primary" | "fallback" | "http";

export type ProviderConfig = {
    /** Primary WSS provider (e.g. Alchemy) – used for block/mempool subscriptions */
    primaryWss?: string;
    /** Fallback WSS provider (e.g. QuickNode) – used if primary disconnects */
    fallbackWss?: string;
    /** HTTP provider (e.g. Chainstack) – used for balance checks, quotes, calls */
    httpUrl: string;
    /** Additional HTTP provider for read-only calls (load distribution) */
    httpFallbackUrl?: string;
};

/**
 * Multi-provider manager for maximum uptime and free-tier optimization.
 *
 * Strategy:
 * - Primary WSS → block subscriptions (Alchemy for mempool)
 * - Fallback WSS → auto-switch if primary drops
 * - HTTP → balance checks, quote calls (separate free tier)
 * - HTTP Fallback → additional provider for load distribution
 */
export class MultiProvider {
    private readonly config: ProviderConfig;
    private primaryWs?: WebSocketProvider;
    private fallbackWs?: WebSocketProvider;
    private readonly httpProvider: JsonRpcProvider;
    private readonly httpFallback?: JsonRpcProvider;
    private activeWsRole: "primary" | "fallback" | "none" = "none";

    constructor(config: ProviderConfig) {
        this.config = config;
        this.httpProvider = new JsonRpcProvider(config.httpUrl);

        if (config.httpFallbackUrl) {
            this.httpFallback = new JsonRpcProvider(config.httpFallbackUrl);
        }
    }

    /** Initialize WebSocket connections */
    async init(): Promise<void> {
        if (this.config.primaryWss) {
            try {
                this.primaryWs = new WebSocketProvider(this.config.primaryWss);
                this.activeWsRole = "primary";
                this.setupWsReconnect(this.primaryWs, "primary");
                logger.info("primary WSS connected");
            } catch (err) {
                logger.warn({ err }, "primary WSS failed, trying fallback");
                await this.switchToFallback();
            }
        }

        if (this.config.fallbackWss && this.activeWsRole !== "fallback") {
            try {
                this.fallbackWs = new WebSocketProvider(this.config.fallbackWss);
                this.setupWsReconnect(this.fallbackWs, "fallback");
                logger.info("fallback WSS connected (standby)");
            } catch (err) {
                logger.warn({ err }, "fallback WSS failed (will use HTTP only)");
            }
        }
    }

    /** Get the best WebSocket provider (primary → fallback → undefined) */
    getWsProvider(): WebSocketProvider | undefined {
        if (this.activeWsRole === "primary" && this.primaryWs) return this.primaryWs;
        if (this.activeWsRole === "fallback" && this.fallbackWs) return this.fallbackWs;
        return this.primaryWs ?? this.fallbackWs;
    }

    /** Get HTTP provider for read calls (distributes load) */
    getHttpProvider(): JsonRpcProvider {
        return this.httpProvider;
    }

    /** Get a provider for read-only calls, with round-robin if fallback available */
    getReadProvider(): JsonRpcProvider {
        if (!this.httpFallback) return this.httpProvider;
        // Simple alternation based on time
        return Date.now() % 2 === 0 ? this.httpProvider : this.httpFallback;
    }

    /** Get active WebSocket role */
    getActiveRole(): string {
        return this.activeWsRole;
    }

    /** Destroy all connections */
    async destroy(): Promise<void> {
        try { this.primaryWs?.destroy(); } catch { /* ignore */ }
        try { this.fallbackWs?.destroy(); } catch { /* ignore */ }
    }

    private async switchToFallback() {
        if (!this.config.fallbackWss) {
            this.activeWsRole = "none";
            logger.warn("no fallback WSS, running HTTP-only");
            return;
        }

        try {
            if (!this.fallbackWs) {
                this.fallbackWs = new WebSocketProvider(this.config.fallbackWss);
                this.setupWsReconnect(this.fallbackWs, "fallback");
            }
            this.activeWsRole = "fallback";
            logger.info("switched to fallback WSS");
        } catch (err) {
            this.activeWsRole = "none";
            logger.error({ err }, "fallback WSS also failed, HTTP-only mode");
        }
    }

    private setupWsReconnect(ws: WebSocketProvider, role: "primary" | "fallback") {
        const rawWs = ws.websocket as any;
        if (typeof rawWs?.addEventListener === "function") {
            rawWs.addEventListener("close", () => {
                logger.warn({ role }, "WSS connection closed");
                if (role === "primary" && this.activeWsRole === "primary") {
                    this.switchToFallback();
                } else if (role === "fallback" && this.activeWsRole === "fallback") {
                    this.activeWsRole = "none";
                    logger.warn("all WSS down, HTTP-only mode");
                }
            });
        }
    }
}
