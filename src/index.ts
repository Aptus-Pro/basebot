import { JsonRpcProvider, WebSocketProvider, Wallet } from "ethers";
import { loadConfig } from "./core/config.js";
import { logger } from "./core/logger.js";
import { createAlerter } from "./core/alerter.js";
import { RuntimeConfig } from "./core/runtimeConfig.js";
import { LeaderWatcher } from "./watcher/leaderWatcher.js";
import { getBestQuote } from "./router/router.js";
import { ExecutionEngine } from "./executor/executionEngine.js";
import { decideCopy } from "./policy/policy.js";
import { CircuitBreaker } from "./policy/circuitBreaker.js";
import { JsonlStore } from "./storage/jsonlStore.js";
import { PnlTracker } from "./analytics/pnlTracker.js";
import { TelegramBot } from "./integrations/telegramBot.js";
import { startHealthServer } from "./integrations/healthServer.js";

async function main() {
  const config = loadConfig();
  const startedAt = new Date();

  // --- Runtime Config (mutable via Telegram, persisted to disk) ---
  const runtimeConfig = new RuntimeConfig(
    {
      leaderAddress: config.leaderAddress ?? "",
      copyRatio: config.copyRatio,
      slippageBps: config.slippageBps,
      maxTradeUsd: config.maxTradeUsd,
      maxGasPriceGwei: config.maxGasPriceGwei,
      dailyLossLimitUsd: config.dailyLossLimitUsd,
      maxTradesPerHour: config.maxTradesPerHour,
      dryRun: config.dryRun,
      tokenAllowlist: config.tokenAllowlist,
      tokenDenylist: config.tokenDenylist,
      rpcPrimaryHttp: config.baseRpcHttp,
      rpcPrimaryWss: config.baseRpcWs,
      rpcFallbackWss: process.env.BASE_RPC_WS_FALLBACK?.trim() || undefined,
      rpcFallbackHttp: process.env.BASE_RPC_HTTP_FALLBACK?.trim() || undefined,
    },
    process.env.CONFIG_FILE?.trim() || "data/runtime-config.json",
  );
  await runtimeConfig.init();

  const alerter = createAlerter({
    telegramBotToken: config.telegramBotToken,
    telegramChatId: config.telegramChatId,
  });

  const store = new JsonlStore(process.env.STATE_FILE?.trim() || "data/bot-events.jsonl");
  await store.init();

  const pnlTracker = new PnlTracker();

  const circuitBreaker = new CircuitBreaker(
    {
      dailyLossLimitUsd: runtimeConfig.get("dailyLossLimitUsd"),
      maxTradesPerHour: runtimeConfig.get("maxTradesPerHour"),
    },
    alerter,
  );

  // --- Check if we have enough config to start trading ---
  const rpcUrl = runtimeConfig.get("rpcPrimaryHttp");
  const leaderAddr = runtimeConfig.get("leaderAddress");
  const isReady = Boolean(rpcUrl) && Boolean(leaderAddr);

  let httpProvider: JsonRpcProvider | undefined;
  let wsProvider: WebSocketProvider | undefined;
  let follower: Wallet | undefined;
  let executor: ExecutionEngine | undefined;
  let watcher: LeaderWatcher | undefined;
  let telegramBot: TelegramBot | undefined;

  // --- Bootstrap trading pipeline (only if RPC + leader configured) ---
  if (isReady) {
    httpProvider = new JsonRpcProvider(rpcUrl!);
    wsProvider = runtimeConfig.get("rpcPrimaryWss")
      ? new WebSocketProvider(runtimeConfig.get("rpcPrimaryWss")!)
      : undefined;
    follower = new Wallet(config.followerPrivateKey, httpProvider);

    executor = new ExecutionEngine({
      provider: httpProvider,
      wallet: follower,
      dryRun: runtimeConfig.get("dryRun"),
      maxGasPriceGwei: runtimeConfig.get("maxGasPriceGwei"),
      approveMax: config.approveMax,
      alerter,
    });

    watcher = createWatcher({
      httpProvider, wsProvider, follower, executor, runtimeConfig,
      circuitBreaker, store, pnlTracker, alerter, config,
    });
    watcher.start();

    // Startup self-test
    try {
      const network = await httpProvider.getNetwork();
      const ethBalance = await httpProvider.getBalance(follower.address);
      logger.info({
        chainId: network.chainId,
        leader: leaderAddr,
        follower: follower.address,
        ethBalance: (Number(ethBalance) / 1e18).toFixed(4),
        dryRun: runtimeConfig.get("dryRun"),
      }, "copy-bot online – trading pipeline active");
    } catch (err) {
      logger.warn({ err }, "startup self-test failed");
    }
  } else {
    logger.info("bot started in SETUP MODE – configure via Telegram");
  }

  // --- Health-Check Server ---
  const healthPort = Number(process.env.HEALTH_PORT ?? "8080");
  startHealthServer(healthPort, {
    circuitBreaker,
    pnlTracker,
    store,
    dryRun: runtimeConfig.get("dryRun"),
    startedAt,
  });

  // --- Telegram Bot (ALWAYS starts – this is the primary control interface) ---
  if (config.telegramBotToken && config.telegramChatId) {
    // Use a dummy watcher for setup mode – gets replaced when trading starts
    const dummyWatcher = watcher ?? {
      setLeader: () => { },
      start: () => { },
      stop: () => { },
    } as unknown as LeaderWatcher;

    telegramBot = new TelegramBot({
      botToken: config.telegramBotToken,
      chatId: config.telegramChatId,
      alerter,
      circuitBreaker,
      store,
      pnlTracker,
      runtimeConfig,
      watcher: dummyWatcher,
      followerAddress: follower?.address ?? "nicht konfiguriert",
    });
    telegramBot.start();

    if (isReady) {
      telegramBot.sendWelcome().catch(() => { });
    } else {
      // Send setup message
      const missing: string[] = [];
      if (!rpcUrl) missing.push("RPC Provider (`/setrpc primary http URL`)");
      if (!leaderAddr) missing.push("Leader Wallet (`/setleader 0x...`)");

      await alerter.send(
        "info",
        `🔧 *BASEBOT Setup Modus*\n\n` +
        `Noch nicht konfiguriert:\n` +
        missing.map(m => `❌ ${m}`).join("\n") + "\n\n" +
        `➡️ /setup für den Setup-Wizard\n\n` +
        `⚠️ _Nach dem Konfigurieren: /kill und Bot neu starten, damit die Trading-Pipeline aktiviert wird._`
      );
    }
  } else {
    logger.warn("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set – no phone control available");
  }

  // --- Heartbeat ---
  setInterval(() => {
    const submitted = store.getSubmittedCount(60 * 60 * 1000);
    const pnl = pnlTracker.getSummary();
    logger.info({
      mode: isReady ? "TRADING" : "SETUP",
      dryRun: runtimeConfig.get("dryRun"),
      leader: runtimeConfig.get("leaderAddress") || "—",
      circuitBreaker: circuitBreaker.isPaused ? "PAUSED" : "active",
      tradesLastHour: submitted,
      pnlToday: pnl.todayPnlFormatted,
    }, "heartbeat");
  }, 30_000).unref();

  // --- Graceful Shutdown ---
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    watcher?.stop();
    telegramBot?.stop();
    await alerter.send("info", `Bot shutting down (${signal})`);
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await new Promise(() => { });
}

// --- Factory: creates the LeaderWatcher with the full trade pipeline ---
function createWatcher(deps: {
  httpProvider: JsonRpcProvider;
  wsProvider?: WebSocketProvider;
  follower: Wallet;
  executor: ExecutionEngine;
  runtimeConfig: RuntimeConfig;
  circuitBreaker: CircuitBreaker;
  store: JsonlStore;
  pnlTracker: PnlTracker;
  alerter: ReturnType<typeof createAlerter>;
  config: ReturnType<typeof loadConfig>;
}): LeaderWatcher {
  const {
    httpProvider, wsProvider, follower, executor, runtimeConfig,
    circuitBreaker, store, pnlTracker, alerter, config,
  } = deps;

  return new LeaderWatcher({
    provider: httpProvider,
    wsProvider,
    leaderAddress: runtimeConfig.get("leaderAddress"),
    handlers: {
      onTradeIntent: async (intent) => {
        if (store.hasLeaderTx(intent.leaderTxHash)) return;

        const cbCheck = circuitBreaker.canTrade();
        if (!cbCheck.allowed) {
          logger.warn({ reason: cbCheck.reason }, "circuit breaker blocked trade");
          await store.append({
            ts: new Date().toISOString(),
            type: "skip",
            leaderTxHash: intent.leaderTxHash,
            reason: cbCheck.reason!,
          });
          return;
        }

        logger.info({ intent }, "leader trade intent detected");

        const runtimeSnapshot = {
          ...config,
          leaderAddress: runtimeConfig.get("leaderAddress"),
          copyRatio: runtimeConfig.get("copyRatio"),
          slippageBps: runtimeConfig.get("slippageBps"),
          maxTradeUsd: runtimeConfig.get("maxTradeUsd"),
          maxGasPriceGwei: runtimeConfig.get("maxGasPriceGwei"),
          dryRun: runtimeConfig.get("dryRun"),
          tokenAllowlist: runtimeConfig.get("tokenAllowlist"),
          tokenDenylist: runtimeConfig.get("tokenDenylist"),
        };

        const decision = await decideCopy(runtimeSnapshot, intent, httpProvider);
        if (decision.decision === "skip") {
          await store.append({
            ts: new Date().toISOString(),
            type: "skip",
            leaderTxHash: intent.leaderTxHash,
            reason: decision.reason,
          });
          logger.info({ reason: decision.reason }, "trade skipped");
          return;
        }

        const copyIntent = { ...intent, amountIn: decision.amountIn };
        circuitBreaker.recordTradeAttempt();

        try {
          const quote = await getBestQuote({
            provider: httpProvider,
            config: runtimeSnapshot,
            intent: copyIntent,
            takerAddress: follower.address,
          });
          logger.info({ quote }, "best quote selected");

          executor.updateSettings({
            dryRun: runtimeConfig.get("dryRun"),
            maxGasPriceGwei: runtimeConfig.get("maxGasPriceGwei"),
          });

          const result = await executor.executeQuote({ quote, tokenIn: copyIntent.tokenIn });
          logger.info({ result }, "execution result");

          if (result.status === "dry_run") {
            await store.append({
              ts: new Date().toISOString(),
              type: "dry_run",
              leaderTxHash: intent.leaderTxHash,
              reason: result.reason,
            });
          } else if (result.status === "skipped") {
            await store.append({
              ts: new Date().toISOString(),
              type: "skip",
              leaderTxHash: intent.leaderTxHash,
              reason: result.reason,
            });
          } else {
            await store.append({
              ts: new Date().toISOString(),
              type: "submitted",
              leaderTxHash: intent.leaderTxHash,
              followerTxHash: result.txHash,
            });
            pnlTracker.recordSimpleTrade({
              leaderTxHash: intent.leaderTxHash,
              followerTxHash: result.txHash,
            });
            await alerter.send("info",
              `✅ Trade executed!\nTx: \`${result.txHash}\`\nLeader: \`${intent.leaderTxHash.slice(0, 12)}...\``
            );
          }
        } catch (err) {
          await store.append({
            ts: new Date().toISOString(),
            type: "error",
            leaderTxHash: intent.leaderTxHash,
            stage: "quote_or_execute",
            message: String((err as any)?.message ?? err),
          });
          logger.warn({ err }, "quote/execute failed");
          await alerter.send("warn", `Trade failed: ${String((err as any)?.message ?? err).slice(0, 200)}`);
        }
      },
    },
  });
}

main().catch(async (err) => {
  logger.error({ err }, "fatal");
  process.exitCode = 1;
});
