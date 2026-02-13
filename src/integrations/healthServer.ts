import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { logger } from "../core/logger.js";
import { CircuitBreaker } from "../policy/circuitBreaker.js";
import { PnlTracker } from "../analytics/pnlTracker.js";
import { JsonlStore } from "../storage/jsonlStore.js";

export type HealthCheckDeps = {
    circuitBreaker: CircuitBreaker;
    pnlTracker: PnlTracker;
    store: JsonlStore;
    dryRun: boolean;
    startedAt: Date;
};

/**
 * Simple HTTP health-check server.
 * GET /health → 200 if running, 503 if circuit breaker paused
 * GET /status → JSON with full bot status
 */
export function startHealthServer(port: number, deps: HealthCheckDeps) {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== "GET") {
            res.writeHead(405);
            res.end("Method Not Allowed");
            return;
        }

        if (req.url === "/health") {
            const healthy = !deps.circuitBreaker.isPaused;
            res.writeHead(healthy ? 200 : 503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                status: healthy ? "ok" : "degraded",
                circuitBreaker: deps.circuitBreaker.isPaused ? "paused" : "active",
                uptime: Math.floor((Date.now() - deps.startedAt.getTime()) / 1000),
            }));
            return;
        }

        if (req.url === "/status") {
            const pnl = deps.pnlTracker.getSummary();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
                status: deps.circuitBreaker.isPaused ? "paused" : "running",
                dryRun: deps.dryRun,
                circuitBreaker: {
                    paused: deps.circuitBreaker.isPaused,
                    reason: deps.circuitBreaker.reason || null,
                },
                trades: {
                    lastHour: deps.store.getSubmittedCount(60 * 60 * 1000),
                    last24h: deps.store.getSubmittedCount(24 * 60 * 60 * 1000),
                    total: deps.store.getEvents().length,
                },
                pnl: {
                    today: pnl.todayPnlFormatted,
                    week: pnl.weekPnlFormatted,
                    total: pnl.totalPnlFormatted,
                    winRate: pnl.winRateFormatted,
                },
                uptime: Math.floor((Date.now() - deps.startedAt.getTime()) / 1000),
            }));
            return;
        }

        res.writeHead(404);
        res.end("Not Found");
    });

    server.listen(port, () => {
        logger.info({ port }, "health-check server listening");
    });

    return server;
}
