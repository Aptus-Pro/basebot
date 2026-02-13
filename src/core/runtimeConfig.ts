import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isAddress, getAddress } from "ethers";
import { logger } from "./logger.js";

/**
 * Runtime-mutable settings that can be changed via Telegram.
 * Persisted to a JSON file so they survive restarts.
 */
export type RuntimeSettings = {
    leaderAddress: string;
    copyRatio: number;
    slippageBps: number;
    maxTradeUsd: number;
    maxGasPriceGwei: number;
    dailyLossLimitUsd: number;
    maxTradesPerHour: number;
    dryRun: boolean;
    tokenAllowlist?: string[];
    tokenDenylist?: string[];

    // RPC Provider URLs
    rpcPrimaryHttp?: string;
    rpcPrimaryWss?: string;
    rpcFallbackWss?: string;
    rpcFallbackHttp?: string;
};

export type RpcRole = "primary" | "fallback";
export type RpcProtocol = "http" | "wss";

type ChangeListener = (key: keyof RuntimeSettings, oldValue: unknown, newValue: unknown) => void;

/**
 * Mutable config store with file persistence and change listeners.
 * Changes via Telegram are applied immediately and survive restarts.
 */
export class RuntimeConfig {
    private settings: RuntimeSettings;
    private readonly filePath: string;
    private readonly listeners: ChangeListener[] = [];

    constructor(initial: RuntimeSettings, filePath: string) {
        this.settings = { ...initial };
        this.filePath = filePath;
    }

    /** Load persisted overrides from disk (if any) */
    async init(): Promise<void> {
        try {
            await fs.mkdir(path.dirname(this.filePath), { recursive: true });
            const data = await fs.readFile(this.filePath, "utf8");
            const overrides = JSON.parse(data) as Partial<RuntimeSettings>;
            this.applyOverrides(overrides);
            logger.info({ file: this.filePath }, "loaded runtime config overrides");
        } catch (err: any) {
            if (err?.code !== "ENOENT") {
                logger.warn({ err }, "failed to load runtime config, using defaults");
            }
        }
    }

    private applyOverrides(overrides: Partial<RuntimeSettings>) {
        if (overrides.leaderAddress && isAddress(overrides.leaderAddress)) {
            this.settings.leaderAddress = getAddress(overrides.leaderAddress);
        }
        if (typeof overrides.copyRatio === "number" && overrides.copyRatio > 0) {
            this.settings.copyRatio = overrides.copyRatio;
        }
        if (typeof overrides.slippageBps === "number" && overrides.slippageBps > 0 && overrides.slippageBps < 10_000) {
            this.settings.slippageBps = overrides.slippageBps;
        }
        if (typeof overrides.maxTradeUsd === "number" && overrides.maxTradeUsd > 0) {
            this.settings.maxTradeUsd = overrides.maxTradeUsd;
        }
        if (typeof overrides.maxGasPriceGwei === "number" && overrides.maxGasPriceGwei > 0) {
            this.settings.maxGasPriceGwei = overrides.maxGasPriceGwei;
        }
        if (typeof overrides.dailyLossLimitUsd === "number" && overrides.dailyLossLimitUsd > 0) {
            this.settings.dailyLossLimitUsd = overrides.dailyLossLimitUsd;
        }
        if (typeof overrides.maxTradesPerHour === "number" && overrides.maxTradesPerHour > 0) {
            this.settings.maxTradesPerHour = overrides.maxTradesPerHour;
        }
        if (typeof overrides.dryRun === "boolean") {
            this.settings.dryRun = overrides.dryRun;
        }
        if (Array.isArray(overrides.tokenAllowlist)) {
            this.settings.tokenAllowlist = overrides.tokenAllowlist;
        }
        if (Array.isArray(overrides.tokenDenylist)) {
            this.settings.tokenDenylist = overrides.tokenDenylist;
        }
        // RPC overrides
        if (typeof overrides.rpcPrimaryHttp === "string" && overrides.rpcPrimaryHttp) {
            this.settings.rpcPrimaryHttp = overrides.rpcPrimaryHttp;
        }
        if (typeof overrides.rpcPrimaryWss === "string" && overrides.rpcPrimaryWss) {
            this.settings.rpcPrimaryWss = overrides.rpcPrimaryWss;
        }
        if (typeof overrides.rpcFallbackWss === "string" && overrides.rpcFallbackWss) {
            this.settings.rpcFallbackWss = overrides.rpcFallbackWss;
        }
        if (typeof overrides.rpcFallbackHttp === "string" && overrides.rpcFallbackHttp) {
            this.settings.rpcFallbackHttp = overrides.rpcFallbackHttp;
        }
    }

    /** Get current value */
    get<K extends keyof RuntimeSettings>(key: K): RuntimeSettings[K] {
        return this.settings[key];
    }

    /** Get a snapshot of all current settings */
    getAll(): Readonly<RuntimeSettings> {
        return { ...this.settings };
    }

    /** Update a single setting, persist, and notify listeners */
    async set<K extends keyof RuntimeSettings>(key: K, value: RuntimeSettings[K]): Promise<void> {
        const old = this.settings[key];
        this.settings[key] = value;
        await this.persist();
        for (const listener of this.listeners) {
            try {
                listener(key, old, value);
            } catch (err) {
                logger.warn({ err }, "runtime config listener error");
            }
        }
        logger.info({ key, old, new: value }, "runtime config updated");
    }

    /** Subscribe to changes */
    onChange(listener: ChangeListener): void {
        this.listeners.push(listener);
    }

    /** Persist current settings to disk atomically */
    private async persist(): Promise<void> {
        const content = JSON.stringify(this.settings, null, 2) + "\n";
        const tmpPath = path.join(
            path.dirname(this.filePath),
            `.tmp-config-${crypto.randomUUID()}.json`,
        );
        await fs.writeFile(tmpPath, content, "utf8");
        await fs.rename(tmpPath, this.filePath);
    }

    // --- Validators ---

    setLeader(address: string): string | null {
        if (!isAddress(address)) return "Invalid address";
        return null;
    }

    validateCopyRatio(ratio: number): string | null {
        if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 100) return "Ratio must be between 0 and 100";
        return null;
    }

    validateSlippageBps(bps: number): string | null {
        if (!Number.isFinite(bps) || bps <= 0 || bps >= 10_000) return "Slippage must be between 1 and 9999 bps";
        return null;
    }

    validateMaxTradeUsd(usd: number): string | null {
        if (!Number.isFinite(usd) || usd <= 0) return "Max trade must be > 0";
        return null;
    }

    validateMaxGasPriceGwei(gwei: number): string | null {
        if (!Number.isFinite(gwei) || gwei <= 0) return "Gas price must be > 0";
        return null;
    }

    validateRpcUrl(url: string, protocol: RpcProtocol): string | null {
        if (!url || url.trim().length === 0) return "URL darf nicht leer sein";
        const trimmed = url.trim();
        if (protocol === "http" && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            return "HTTP URL muss mit http:// oder https:// beginnen";
        }
        if (protocol === "wss" && !trimmed.startsWith("wss://") && !trimmed.startsWith("ws://")) {
            return "WSS URL muss mit wss:// oder ws:// beginnen";
        }
        return null;
    }

    /** Get RPC provider status summary */
    getRpcStatus(): { role: string; protocol: string; url: string; status: string }[] {
        const result: { role: string; protocol: string; url: string; status: string }[] = [];

        const add = (role: string, protocol: string, url: string | undefined) => {
            if (url) {
                result.push({ role, protocol, url: this.maskUrl(url), status: "✅" });
            } else {
                result.push({ role, protocol, url: "—", status: "❌" });
            }
        };

        add("Primary", "HTTP", this.settings.rpcPrimaryHttp);
        add("Primary", "WSS", this.settings.rpcPrimaryWss);
        add("Fallback", "WSS", this.settings.rpcFallbackWss);
        add("Fallback", "HTTP", this.settings.rpcFallbackHttp);

        return result;
    }

    /** Count configured providers */
    getProviderCount(): number {
        let count = 0;
        if (this.settings.rpcPrimaryHttp) count++;
        if (this.settings.rpcFallbackWss) count++;
        if (this.settings.rpcFallbackHttp) count++;
        return count;
    }

    /** Mask a URL for display (show provider, hide API key) */
    private maskUrl(url: string): string {
        try {
            const u = new URL(url);
            const host = u.hostname;
            // Detect provider from hostname
            if (host.includes("alchemy")) return `Alchemy (${u.protocol}//...${host.split(".").slice(-2).join(".")})`;
            if (host.includes("quiknode") || host.includes("quicknode")) return `QuickNode (${u.protocol}//...${host.split(".").slice(-3).join(".")})`;
            if (host.includes("chainstack")) return `Chainstack (${u.protocol}//...)`;
            if (host.includes("infura")) return `Infura (${u.protocol}//...)`;
            if (host.includes("ankr")) return `Ankr (${u.protocol}//...)`;
            if (host.includes("blast")) return `BlastAPI (${u.protocol}//...)`;
            return `${u.protocol}//${host.slice(0, 15)}...`;
        } catch {
            return url.slice(0, 20) + "...";
        }
    }
}
