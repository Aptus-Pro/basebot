import "dotenv/config";
import { isAddress } from "ethers";

export type QuoteSource = "0x" | "odos";

export type AppConfig = {
  /** HTTP RPC – optional, can be set via Telegram */
  baseRpcHttp?: string;
  baseRpcWs?: string;
  /** Leader address – optional, can be set via Telegram */
  leaderAddress?: string;
  /** Follower private key – REQUIRED (never send over Telegram!) */
  followerPrivateKey: string;
  copyRatio: number;
  slippageBps: number;
  maxTradeUsd: number;
  tokenAllowlist?: string[];
  tokenDenylist?: string[];
  quoteSources: QuoteSource[];
  dryRun: boolean;
  maxGasPriceGwei: number;
  dailyLossLimitUsd: number;
  maxTradesPerHour: number;
  approveMax: boolean;
  /** Telegram bot token – REQUIRED for phone control */
  telegramBotToken?: string;
  /** Telegram chat ID – REQUIRED for phone control */
  telegramChatId?: string;
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var: ${name}`);
  return value;
}

function parseNumberEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}`);
  return n;
}

function parseBooleanEnv(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "y") return true;
  if (v === "0" || v === "false" || v === "no" || v === "n") return false;
  throw new Error(`Invalid boolean for ${name}`);
}

function parseAddressListEnv(name: string): string[] | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return undefined;
  for (const addr of list) {
    if (!isAddress(addr)) throw new Error(`Invalid address in ${name}: ${addr}`);
  }
  return list;
}

function parseQuoteSources(raw: string | undefined): QuoteSource[] {
  const normalized = (raw ?? "0x,odos").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const sources: QuoteSource[] = [];
  for (const item of normalized) {
    if (item === "0x") sources.push("0x");
    else if (item === "odos") sources.push("odos");
    else throw new Error(`Unsupported QUOTE_SOURCES entry: ${item}`);
  }
  return sources.length ? sources : ["0x"];
}

export function loadConfig(): AppConfig {
  // REQUIRED: private key (never send over Telegram!)
  const followerPrivateKey = requireEnv("FOLLOWER_PRIVATE_KEY");

  // OPTIONAL: can be set later via Telegram /setrpc and /setleader
  const baseRpcHttp = process.env.BASE_RPC_HTTP?.trim() || undefined;
  const baseRpcWs = process.env.BASE_RPC_WS?.trim() || undefined;
  const leaderRaw = process.env.LEADER_ADDRESS?.trim() || undefined;
  const leaderAddress = leaderRaw && isAddress(leaderRaw) ? leaderRaw : undefined;

  const copyRatio = parseNumberEnv("COPY_RATIO", 1);
  const slippageBps = parseNumberEnv("SLIPPAGE_BPS", 50);
  const maxTradeUsd = parseNumberEnv("MAX_TRADE_USD", 250);

  if (copyRatio <= 0) throw new Error("COPY_RATIO must be > 0");
  if (slippageBps <= 0 || slippageBps >= 10_000) throw new Error("SLIPPAGE_BPS must be in (0, 10000)");
  if (maxTradeUsd <= 0) throw new Error("MAX_TRADE_USD must be > 0");

  const tokenAllowlist = parseAddressListEnv("TOKEN_ALLOWLIST");
  const tokenDenylist = parseAddressListEnv("TOKEN_DENYLIST");
  const quoteSources = parseQuoteSources(process.env.QUOTE_SOURCES);
  const dryRun = parseBooleanEnv("DRY_RUN", true);

  const maxGasPriceGwei = parseNumberEnv("MAX_GAS_PRICE_GWEI", 50);
  const dailyLossLimitUsd = parseNumberEnv("DAILY_LOSS_LIMIT_USD", 500);
  const maxTradesPerHour = parseNumberEnv("MAX_TRADES_PER_HOUR", 20);
  const approveMax = parseBooleanEnv("APPROVE_MAX", true);

  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID?.trim() || undefined;

  return {
    baseRpcHttp,
    baseRpcWs,
    leaderAddress,
    followerPrivateKey,
    copyRatio,
    slippageBps,
    maxTradeUsd,
    tokenAllowlist,
    tokenDenylist,
    quoteSources,
    dryRun,
    maxGasPriceGwei,
    dailyLossLimitUsd,
    maxTradesPerHour,
    approveMax,
    telegramBotToken,
    telegramChatId,
  };
}
