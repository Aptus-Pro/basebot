import { isAddress, getAddress, JsonRpcProvider } from "ethers";
import { logger } from "../core/logger.js";
import { Alerter } from "../core/alerter.js";
import { CircuitBreaker } from "../policy/circuitBreaker.js";
import { JsonlStore } from "../storage/jsonlStore.js";
import { PnlTracker } from "../analytics/pnlTracker.js";
import { RuntimeConfig } from "../core/runtimeConfig.js";
import { LeaderWatcher } from "../watcher/leaderWatcher.js";

export type TelegramBotConfig = {
    botToken: string;
    chatId: string;
    alerter: Alerter;
    circuitBreaker: CircuitBreaker;
    store: JsonlStore;
    pnlTracker: PnlTracker;
    runtimeConfig: RuntimeConfig;
    watcher: LeaderWatcher;
    followerAddress: string;
};

/**
 * Interactive Telegram bot for full bot control from your phone.
 *
 * Monitoring:   /status  /pnl  /trades
 * Config:       /setleader  /setsize  /setratio  /setslippage  /setgas  /setloss  /settings
 * Providers:    /setrpc  /providers
 * Control:      /pause  /resume  /dryrun  /live  /kill
 * Setup:        /setup (guided wizard)
 */
export class TelegramBot {
    private readonly config: TelegramBotConfig;
    private readonly baseUrl: string;
    private lastUpdateId = 0;
    private pollingInterval?: ReturnType<typeof setInterval>;
    private stopped = false;
    private setupStarted = false;

    constructor(config: TelegramBotConfig) {
        this.config = config;
        this.baseUrl = `https://api.telegram.org/bot${config.botToken}`;
    }

    start() {
        this.pollingInterval = setInterval(() => this.poll(), 2000);
        logger.info("telegram bot polling started");
    }

    /** Send the startup/welcome message and check if setup is needed */
    async sendWelcome() {
        const rc = this.config.runtimeConfig;
        const providerCount = rc.getProviderCount();

        if (providerCount === 0 && !rc.get("rpcPrimaryHttp")) {
            // No providers configured via runtime config – check if env vars are set
            // If the bot is running, env vars must exist, so skip the wizard prompt
            await this.send(
                "🤖 *BASEBOT online!*\n\n" +
                "RPC Providers über Env-Vars konfiguriert.\n" +
                "Für zusätzliche Provider:\n" +
                "`/setrpc primary http URL`\n" +
                "`/setrpc fallback wss URL`\n\n" +
                "Oder `/setup` für den Setup-Wizard.\n" +
                "`/help` für alle Commands."
            );
        } else {
            const status = providerCount >= 3 ? "🟢" : providerCount >= 2 ? "🟡" : "🔴";
            await this.send(
                "🤖 *BASEBOT online!*\n\n" +
                `${status} ${providerCount} Provider konfiguriert\n` +
                `👀 Leader: \`${rc.get("leaderAddress")}\`\n` +
                `🔄 Mode: ${rc.get("dryRun") ? "DRY RUN" : "LIVE"}\n\n` +
                "`/status` für Details | `/help` für alle Commands"
            );
        }
    }

    stop() {
        this.stopped = true;
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = undefined;
        }
    }

    private async poll() {
        if (this.stopped) return;
        try {
            const url = new URL("/getUpdates", this.baseUrl);
            url.searchParams.set("offset", String(this.lastUpdateId + 1));
            url.searchParams.set("timeout", "1");
            url.searchParams.set("allowed_updates", JSON.stringify(["message"]));

            const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) return;

            const data = (await res.json()) as {
                ok: boolean;
                result: Array<{
                    update_id: number;
                    message?: { chat: { id: number }; text?: string };
                }>;
            };

            if (!data.ok || !data.result?.length) return;

            for (const update of data.result) {
                this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id);
                const msg = update.message;
                if (!msg?.text) continue;
                if (String(msg.chat.id) !== this.config.chatId) continue;

                await this.handleCommand(msg.text.trim());
            }
        } catch {
            // Silently ignore polling errors
        }
    }

    private async handleCommand(text: string) {
        const parts = text.split(/\s+/);
        const cmd = parts[0].toLowerCase();
        const arg = parts.slice(1).join(" ").trim();

        switch (cmd) {
            // --- Monitoring ---
            case "/status": return this.cmdStatus();
            case "/pnl": return this.cmdPnl();
            case "/trades": return this.cmdTrades();
            case "/settings": return this.cmdSettings();

            // --- Config ---
            case "/setleader": return this.cmdSetLeader(arg);
            case "/setsize": return this.cmdSetSize(arg);
            case "/setratio": return this.cmdSetRatio(arg);
            case "/setslippage": return this.cmdSetSlippage(arg);
            case "/setgas": return this.cmdSetGas(arg);
            case "/setloss": return this.cmdSetLoss(arg);

            // --- Providers ---
            case "/setrpc": return this.cmdSetRpc(parts.slice(1));
            case "/providers": return this.cmdProviders();
            case "/testrpc": return this.cmdTestRpc(arg);
            case "/setup": return this.cmdSetup();

            // --- Control ---
            case "/pause": return this.cmdPause();
            case "/resume": return this.cmdResume();
            case "/dryrun": return this.cmdDryRun();
            case "/live": return this.cmdLive();
            case "/kill": return this.cmdKill();
            case "/help": return this.cmdHelp();
            default:
                if (cmd.startsWith("/")) {
                    await this.send("❓ Unbekannter Command. /help für alle Commands.");
                }
        }
    }

    // ==================== MONITORING ====================

    private async cmdStatus() {
        const rc = this.config.runtimeConfig;
        const cb = this.config.circuitBreaker;
        const store = this.config.store;
        const pnl = this.config.pnlTracker.getSummary();
        const providers = rc.getRpcStatus();
        const activeProviders = providers.filter(p => p.status === "✅").length;

        const lines = [
            "📊 *Bot Status*",
            "",
            `🔄 Mode: ${rc.get("dryRun") ? "🔍 DRY RUN" : "🟢 LIVE"}`,
            `🛡️ Circuit Breaker: ${cb.isPaused ? "⏸️ PAUSED" : "✅ Active"}`,
            cb.isPaused ? `   ↳ ${cb.reason}` : "",
            "",
            `👀 Leader: \`${rc.get("leaderAddress")}\``,
            `👛 Follower: \`${this.config.followerAddress}\``,
            `🌐 Provider: ${activeProviders}/4 aktiv`,
            "",
            `📈 Trades/h: ${store.getSubmittedCount(60 * 60 * 1000)}`,
            `📅 Trades/24h: ${store.getSubmittedCount(24 * 60 * 60 * 1000)}`,
            `💰 PnL heute: ${pnl.todayPnlFormatted}`,
            `📊 Win Rate: ${pnl.winRateFormatted}`,
        ].filter(Boolean);

        await this.send(lines.join("\n"));
    }

    private async cmdPnl() {
        const pnl = this.config.pnlTracker.getSummary();
        const lines = [
            "💰 *PnL Report*",
            "",
            `Heute: ${pnl.todayPnlFormatted}`,
            `7 Tage: ${pnl.weekPnlFormatted}`,
            `Gesamt: ${pnl.totalPnlFormatted}`,
            "",
            `Trades: ${pnl.totalTrades}`,
            `Wins: ${pnl.wins} | Losses: ${pnl.losses}`,
            `Win Rate: ${pnl.winRateFormatted}`,
            `Ø Win: ${pnl.avgWinFormatted}`,
            `Ø Loss: ${pnl.avgLossFormatted}`,
        ];
        await this.send(lines.join("\n"));
    }

    private async cmdTrades() {
        const events = this.config.store.getEvents();
        const recent = events.slice(-10).reverse();

        if (recent.length === 0) {
            await this.send("📋 Keine Trades bisher.");
            return;
        }

        const lines = ["📋 *Letzte 10 Events*", ""];
        for (const evt of recent) {
            const time = new Date(evt.ts).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
            if (evt.type === "submitted") {
                lines.push(`✅ ${time} \`${evt.followerTxHash.slice(0, 12)}...\``);
            } else if (evt.type === "skip") {
                lines.push(`⏭️ ${time} ${evt.reason.slice(0, 50)}`);
            } else if (evt.type === "error") {
                lines.push(`❌ ${time} ${evt.message.slice(0, 50)}`);
            } else if (evt.type === "dry_run") {
                lines.push(`🔍 ${time} dry run`);
            }
        }
        await this.send(lines.join("\n"));
    }

    private async cmdSettings() {
        const rc = this.config.runtimeConfig;
        const s = rc.getAll();
        const lines = [
            "⚙️ *Aktuelle Settings*",
            "",
            `👀 Leader: \`${s.leaderAddress}\``,
            `📊 Copy Ratio: ${s.copyRatio}x`,
            `💵 Max Trade: $${s.maxTradeUsd}`,
            `📉 Slippage: ${s.slippageBps} bps (${(s.slippageBps / 100).toFixed(2)}%)`,
            `⛽ Max Gas: ${s.maxGasPriceGwei} gwei`,
            `🛑 Loss Limit: $${s.dailyLossLimitUsd}/Tag`,
            `📊 Max Trades: ${s.maxTradesPerHour}/Stunde`,
            `🔄 Modus: ${s.dryRun ? "DRY RUN" : "LIVE"}`,
            "",
            "_Werte ändern:_",
            "`/setleader 0x...`",
            "`/setsize 50` (USD)",
            "`/setratio 0.5` (Faktor)",
            "`/setslippage 100` (bps)",
        ];
        await this.send(lines.join("\n"));
    }

    // ==================== CONFIG ====================

    private async cmdSetLeader(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setleader 0x...`\n\nAktuelle Leader: `" + this.config.runtimeConfig.get("leaderAddress") + "`");
            return;
        }
        if (!isAddress(arg)) {
            await this.send("❌ Ungültige Adresse.");
            return;
        }
        const address = getAddress(arg);
        await this.config.runtimeConfig.set("leaderAddress", address);
        this.config.watcher.setLeader(address);
        await this.send(`✅ Leader geändert:\n\`${address}\`\n\nBot trackt jetzt diese Wallet.`);
    }

    private async cmdSetSize(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setsize 50`\n\nAktuell: $" + this.config.runtimeConfig.get("maxTradeUsd"));
            return;
        }
        const value = Number(arg);
        const err = this.config.runtimeConfig.validateMaxTradeUsd(value);
        if (err) { await this.send(`❌ ${err}`); return; }
        await this.config.runtimeConfig.set("maxTradeUsd", value);
        await this.send(`✅ Max Trade Size: *$${value}*`);
    }

    private async cmdSetRatio(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setratio 0.5`\n\nAktuell: " + this.config.runtimeConfig.get("copyRatio") + "x");
            return;
        }
        const value = Number(arg);
        const err = this.config.runtimeConfig.validateCopyRatio(value);
        if (err) { await this.send(`❌ ${err}`); return; }
        await this.config.runtimeConfig.set("copyRatio", value);
        await this.send(`✅ Copy Ratio: *${value}x*\n\nLeader tradet $100 → Bot tradet $${(100 * value).toFixed(0)}`);
    }

    private async cmdSetSlippage(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setslippage 100`\n\nAktuell: " + this.config.runtimeConfig.get("slippageBps") + " bps");
            return;
        }
        const value = Number(arg);
        const err = this.config.runtimeConfig.validateSlippageBps(value);
        if (err) { await this.send(`❌ ${err}`); return; }
        await this.config.runtimeConfig.set("slippageBps", value);
        await this.send(`✅ Slippage: *${value} bps* (${(value / 100).toFixed(2)}%)`);
    }

    private async cmdSetGas(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setgas 30`\n\nAktuell: " + this.config.runtimeConfig.get("maxGasPriceGwei") + " gwei");
            return;
        }
        const value = Number(arg);
        const err = this.config.runtimeConfig.validateMaxGasPriceGwei(value);
        if (err) { await this.send(`❌ ${err}`); return; }
        await this.config.runtimeConfig.set("maxGasPriceGwei", value);
        await this.send(`✅ Max Gas Price: *${value} gwei*`);
    }

    private async cmdSetLoss(arg: string) {
        if (!arg) {
            await this.send("⚠️ Usage: `/setloss 200`\n\nAktuell: $" + this.config.runtimeConfig.get("dailyLossLimitUsd"));
            return;
        }
        const value = Number(arg);
        if (!Number.isFinite(value) || value <= 0) {
            await this.send("❌ Loss Limit muss > 0 sein.");
            return;
        }
        await this.config.runtimeConfig.set("dailyLossLimitUsd", value);
        await this.send(`✅ Daily Loss Limit: *$${value}*`);
    }

    // ==================== PROVIDERS ====================

    private async cmdProviders() {
        const rc = this.config.runtimeConfig;
        const providers = rc.getRpcStatus();
        const count = providers.filter(p => p.status === "✅").length;

        const statusIcon = count >= 3 ? "🟢" : count >= 2 ? "🟡" : "🔴";

        const lines = [
            `🌐 *RPC Provider* ${statusIcon} (${count}/4)`,
            "",
        ];

        for (const p of providers) {
            lines.push(`${p.status} *${p.role}* (${p.protocol}): ${p.url}`);
        }

        lines.push(
            "",
            count < 3 ? "⚠️ _Empfehlung: mindestens 3 Provider für Redundanz_" : "✅ _Gute Redundanz!_",
            "",
            "*Provider einrichten:*",
            "`/setrpc primary http https://...`",
            "`/setrpc primary wss wss://...`",
            "`/setrpc fallback wss wss://...`",
            "`/setrpc fallback http https://...`",
            "",
            "*Testen:*",
            "`/testrpc https://your-rpc-url`",
        );

        await this.send(lines.join("\n"));
    }

    private async cmdSetRpc(args: string[]) {
        // Usage: /setrpc <role> <protocol> <url>
        // Example: /setrpc primary http https://base-mainnet.g.alchemy.com/v2/KEY
        if (args.length < 3) {
            await this.send(
                "⚠️ *Usage:*\n" +
                "`/setrpc <role> <protocol> <url>`\n\n" +
                "*role:* `primary` oder `fallback`\n" +
                "*protocol:* `http` oder `wss`\n\n" +
                "*Beispiele:*\n" +
                "`/setrpc primary http https://base-mainnet.g.alchemy.com/v2/KEY`\n" +
                "`/setrpc primary wss wss://base-mainnet.g.alchemy.com/v2/KEY`\n" +
                "`/setrpc fallback wss wss://quiknode-endpoint`\n" +
                "`/setrpc fallback http https://chainstack-endpoint`"
            );
            return;
        }

        const role = args[0].toLowerCase();
        const protocol = args[1].toLowerCase();
        const url = args[2].trim();

        if (role !== "primary" && role !== "fallback") {
            await this.send("❌ Role muss `primary` oder `fallback` sein.");
            return;
        }

        if (protocol !== "http" && protocol !== "wss") {
            await this.send("❌ Protocol muss `http` oder `wss` sein.");
            return;
        }

        const rc = this.config.runtimeConfig;
        const validationErr = rc.validateRpcUrl(url, protocol as "http" | "wss");
        if (validationErr) {
            await this.send(`❌ ${validationErr}`);
            return;
        }

        // Map to config key
        const keyMap: Record<string, keyof typeof rc extends never ? never : string> = {
            "primary-http": "rpcPrimaryHttp",
            "primary-wss": "rpcPrimaryWss",
            "fallback-wss": "rpcFallbackWss",
            "fallback-http": "rpcFallbackHttp",
        };
        const configKey = keyMap[`${role}-${protocol}`] as any;

        // Test the connection first
        await this.send("🔄 Teste Verbindung...");
        const testResult = await this.testRpcConnection(url);
        if (!testResult.ok) {
            await this.send(`❌ Verbindung fehlgeschlagen: ${testResult.error}\n\nURL wurde NICHT gespeichert.`);
            return;
        }

        await rc.set(configKey, url);

        const providerCount = rc.getProviderCount();
        const statusIcon = providerCount >= 3 ? "🟢" : providerCount >= 2 ? "🟡" : "🔴";

        await this.send(
            `✅ *${role.charAt(0).toUpperCase() + role.slice(1)} ${protocol.toUpperCase()}* gesetzt!\n\n` +
            `🌐 Chain: Base (${testResult.chainId})\n` +
            `📦 Block: #${testResult.blockNumber}\n` +
            `⏱️ Latenz: ${testResult.latencyMs}ms\n\n` +
            `${statusIcon} ${providerCount} Provider konfiguriert\n\n` +
            `⚠️ _Neustart nötig um neue Provider zu aktivieren._\n` +
            `_Oder /kill und neu starten._`
        );
    }

    private async cmdTestRpc(url: string) {
        if (!url) {
            await this.send("⚠️ Usage: `/testrpc https://your-rpc-url`");
            return;
        }

        await this.send("🔄 Teste Verbindung...");
        const result = await this.testRpcConnection(url.trim());

        if (result.ok) {
            await this.send(
                "✅ *Verbindung OK!*\n\n" +
                `🌐 Chain ID: ${result.chainId}\n` +
                `📦 Block: #${result.blockNumber}\n` +
                `⏱️ Latenz: ${result.latencyMs}ms\n\n` +
                `_Speichern mit:_\n` +
                "`/setrpc primary http " + url.trim().slice(0, 30) + "...`"
            );
        } else {
            await this.send(`❌ *Verbindung fehlgeschlagen*\n\n${result.error}`);
        }
    }

    private async testRpcConnection(url: string): Promise<{
        ok: boolean;
        chainId?: string;
        blockNumber?: string;
        latencyMs?: number;
        error?: string;
    }> {
        try {
            const provider = new JsonRpcProvider(url);
            const start = Date.now();
            const [network, blockNumber] = await Promise.all([
                provider.getNetwork(),
                provider.getBlockNumber(),
            ]);
            const latencyMs = Date.now() - start;

            if (network.chainId !== 8453n) {
                return { ok: false, error: `Falsche Chain! Erwartet: Base (8453), Erhalten: ${network.chainId}` };
            }

            provider.destroy();
            return { ok: true, chainId: String(network.chainId), blockNumber: String(blockNumber), latencyMs };
        } catch (err) {
            return { ok: false, error: String((err as any)?.message ?? err).slice(0, 200) };
        }
    }

    private async cmdSetup() {
        const rc = this.config.runtimeConfig;
        const providers = rc.getRpcStatus();
        const configured = providers.filter(p => p.status === "✅").length;

        const lines = [
            "🧙 *BASEBOT Setup Wizard*",
            "",
            `Aktuell: ${configured}/4 Provider konfiguriert`,
            "",
            "━━━━━━━━━━━━━━━━━━━━",
            "",
            "📋 *Schritt 1: RPC Provider*",
            "_Mindestens 1 nötig, 3 empfohlen ($0)_",
            "",
            "*Kostenlose Anbieter:*",
            "1️⃣ *Alchemy* (empfohlen) → alchemy.com",
            "   300M Compute Units/Mo, WSS ✅",
            "   → `/setrpc primary http https://base-mainnet.g.alchemy.com/v2/KEY`",
            "   → `/setrpc primary wss wss://base-mainnet.g.alchemy.com/v2/KEY`",
            "",
            "2️⃣ *QuickNode* → quicknode.com",
            "   1 Free Endpoint, WSS ✅",
            "   → `/setrpc fallback wss wss://...`",
            "",
            "3️⃣ *Chainstack* → chainstack.com",
            "   3M req/Mo, kein WSS",
            "   → `/setrpc fallback http https://...`",
            "",
            "━━━━━━━━━━━━━━━━━━━━",
            "",
            "📋 *Schritt 2: Leader Wallet*",
            "`/setleader 0x...`",
            "",
            "📋 *Schritt 3: Trade Settings*",
            "`/setsize 25` – Max $ pro Trade",
            "`/setratio 0.5` – Copy Ratio",
            "",
            "📋 *Schritt 4: Starten*",
            "`/dryrun` – Erst testen",
            "`/live` – Echte Trades",
            "",
            "━━━━━━━━━━━━━━━━━━━━",
            "",
            "Status prüfen: `/providers`",
            "Alle Settings: `/settings`",
        ];

        await this.send(lines.join("\n"));
    }

    // ==================== CONTROL ====================

    private async cmdPause() {
        const cb = this.config.circuitBreaker;
        if (cb.isPaused) {
            await this.send("⏸️ Bereits pausiert.");
            return;
        }
        await cb.recordTrade(-Infinity);
        await this.send("⏸️ *Bot pausiert.*\nKeine neuen Trades.\n\n/resume zum Fortsetzen.");
    }

    private async cmdResume() {
        const cb = this.config.circuitBreaker;
        if (!cb.isPaused) {
            await this.send("✅ Bot läuft bereits.");
            return;
        }
        cb.resume();
        await this.send("▶️ *Bot fortgesetzt.*\nCircuit Breaker zurückgesetzt.");
    }

    private async cmdDryRun() {
        await this.config.runtimeConfig.set("dryRun", true);
        await this.send("🔍 *DRY RUN aktiviert.*\nBot simuliert Trades ohne echte Transaktionen.");
    }

    private async cmdLive() {
        if (this.config.runtimeConfig.get("dryRun")) {
            await this.config.runtimeConfig.set("dryRun", false);
            await this.send(
                "🟢 *LIVE Modus aktiv.*\n\n" +
                "⚠️ Echte Transaktionen ab jetzt!\n" +
                "Max Trade: $" + this.config.runtimeConfig.get("maxTradeUsd") + "\n\n" +
                "/pause zum Stoppen"
            );
        } else {
            await this.send("🟢 Bot ist bereits im LIVE Modus.");
        }
    }

    private async cmdKill() {
        await this.send("💀 *Emergency Shutdown...*");
        logger.error("KILL command received via Telegram");
        await this.config.alerter.send("critical", "Bot killed via Telegram /kill command");
        this.stop();
        setTimeout(() => process.exit(1), 1000);
    }

    private async cmdHelp() {
        const lines = [
            "🤖 *BASEBOT Commands*",
            "",
            "*📊 Monitoring:*",
            "/status – Bot Status + PnL",
            "/pnl – Profit & Loss Report",
            "/trades – Letzte 10 Events",
            "/settings – Alle Einstellungen",
            "",
            "*⚙️ Konfiguration:*",
            "/setleader `0x...` – Leader Wallet",
            "/setsize `50` – Max Trade USD",
            "/setratio `0.5` – Copy Ratio",
            "/setslippage `100` – Slippage (bps)",
            "/setgas `30` – Max Gas (gwei)",
            "/setloss `200` – Daily Loss Limit",
            "",
            "*🌐 Provider:*",
            "/providers – Provider Status",
            "/setrpc – RPC Endpoint setzen",
            "/testrpc – RPC Endpoint testen",
            "/setup – Setup Wizard",
            "",
            "*🎮 Steuerung:*",
            "/pause – Trading pausieren",
            "/resume – Trading fortsetzen",
            "/dryrun – Simulationsmodus",
            "/live – Echte Trades (⚠️)",
            "/kill – Emergency Shutdown",
        ];
        await this.send(lines.join("\n"));
    }

    private async send(text: string) {
        try {
            await fetch(`${this.baseUrl}/sendMessage`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    chat_id: this.config.chatId,
                    text,
                    parse_mode: "Markdown",
                    disable_web_page_preview: true,
                }),
            });
        } catch (err) {
            logger.warn({ err }, "telegram sendMessage failed");
        }
    }
}
