import { Interface, Log, TransactionReceipt, TransactionResponse, getAddress } from "ethers";
import { BASE_CHAIN_ID, BASE_WETH } from "../core/base.js";
import { TradeIntent } from "../core/types.js";
import { logger } from "../core/logger.js";
import { isKnownDexRouter } from "../core/dexRouters.js";

const erc20Interface = new Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const WETH_INTERFACE = new Interface([
  "event Deposit(address indexed dst, uint256 wad)",
  "event Withdrawal(address indexed src, uint256 wad)",
]);

const transferEvent = erc20Interface.getEvent("Transfer");
if (!transferEvent) throw new Error("ERC20 Transfer event not found");
const TRANSFER_TOPIC = transferEvent.topicHash;

const depositEvent = WETH_INTERFACE.getEvent("Deposit");
const withdrawalEvent = WETH_INTERFACE.getEvent("Withdrawal");
const DEPOSIT_TOPIC = depositEvent?.topicHash;
const WITHDRAWAL_TOPIC = withdrawalEvent?.topicHash;

export type DecodedTrade = {
  intent: TradeIntent;
  confidence: "high" | "medium";
  dexName?: string;
};

function normalizeAddress(addr: string): string {
  return getAddress(addr);
}

function isTransferLog(log: Log): boolean {
  return log.topics?.[0] === TRANSFER_TOPIC;
}

function isWethEvent(log: Log): boolean {
  if (!log.topics?.[0]) return false;
  const weth = normalizeAddress(BASE_WETH);
  if (normalizeAddress(log.address) !== weth) return false;
  return log.topics[0] === DEPOSIT_TOPIC || log.topics[0] === WITHDRAWAL_TOPIC;
}

/**
 * Decode leader swap from transaction receipt.
 * Supports:
 * - Simple 2-token swaps (A → B)
 * - Multi-hop swaps (A → B → C) — resolves to net deltas
 * - Native ETH wrapping/unwrapping (WETH Deposit/Withdrawal events)
 * - DEX Router Whitelist — ignores non-DEX transactions
 */
export function decodeLeaderSwapFromReceipt(args: {
  leaderAddress: string;
  tx: TransactionResponse;
  receipt: TransactionReceipt;
}): DecodedTrade | null {
  const leader = normalizeAddress(args.leaderAddress);
  if (!args.tx.to) return null;

  // --- DEX Router Whitelist Check ---
  const routerCheck = isKnownDexRouter(args.tx.to);
  if (!routerCheck.known) {
    // Also check if any internal calls went to a known router
    // by checking if the tx interacted with known contracts via logs
    const logsFromKnownDex = args.receipt.logs.some((log) => isKnownDexRouter(log.address).known);
    if (!logsFromKnownDex) {
      logger.debug(
        { txTo: args.tx.to, txHash: args.tx.hash },
        "ignoring tx: not from a known DEX router",
      );
      return null;
    }
  }
  const dexName = routerCheck.name;

  const deltas = new Map<string, bigint>();

  // Process ERC20 Transfer events
  for (const log of args.receipt.logs) {
    if (!isTransferLog(log)) continue;
    let parsed: ReturnType<typeof erc20Interface.parseLog> | null;
    try {
      parsed = erc20Interface.parseLog(log);
    } catch {
      continue;
    }
    if (!parsed) continue;

    const from = normalizeAddress(parsed.args.from);
    const to = normalizeAddress(parsed.args.to);
    const value = parsed.args.value as bigint;

    if (from !== leader && to !== leader) continue;

    const token = normalizeAddress(log.address);
    const current = deltas.get(token) ?? 0n;
    const next = from === leader ? current - value : current + value;
    deltas.set(token, next);
  }

  // Process WETH Deposit/Withdrawal events (native ETH wrapping)
  for (const log of args.receipt.logs) {
    if (!isWethEvent(log)) continue;
    try {
      if (log.topics[0] === DEPOSIT_TOPIC) {
        const parsed = WETH_INTERFACE.parseLog(log);
        if (parsed && normalizeAddress(parsed.args.dst) === leader) {
          // Leader wrapped ETH → WETH (counts as WETH received)
          const wethAddr = normalizeAddress(BASE_WETH);
          const current = deltas.get(wethAddr) ?? 0n;
          deltas.set(wethAddr, current + (parsed.args.wad as bigint));
        }
      } else if (log.topics[0] === WITHDRAWAL_TOPIC) {
        const parsed = WETH_INTERFACE.parseLog(log);
        if (parsed && normalizeAddress(parsed.args.src) === leader) {
          // Leader unwrapped WETH → ETH (counts as WETH sent)
          const wethAddr = normalizeAddress(BASE_WETH);
          const current = deltas.get(wethAddr) ?? 0n;
          deltas.set(wethAddr, current - (parsed.args.wad as bigint));
        }
      }
    } catch {
      continue;
    }
  }

  // Filter out zero deltas
  const nonZero = [...deltas.entries()].filter(([, delta]) => delta !== 0n);

  // Standard case: exactly 2 non-zero deltas (one in, one out)
  if (nonZero.length === 2) {
    const negative = nonZero.find(([, d]) => d < 0n);
    const positive = nonZero.find(([, d]) => d > 0n);
    if (!negative || !positive) return null;

    const [tokenIn, deltaIn] = negative;
    const [tokenOut] = positive;

    return {
      intent: {
        kind: "swap",
        chainId: BASE_CHAIN_ID,
        leaderTxHash: args.tx.hash,
        leaderFrom: normalizeAddress(args.tx.from),
        to: normalizeAddress(args.tx.to),
        tokenIn,
        tokenOut,
        amountIn: -deltaIn,
      },
      confidence: "high",
      dexName,
    };
  }

  // Multi-hop case: more than 2 non-zero deltas
  // Take the largest negative (tokenIn) and largest positive (tokenOut)
  if (nonZero.length > 2) {
    const negatives = nonZero.filter(([, d]) => d < 0n).sort((a, b) => (a[1] < b[1] ? -1 : 1));
    const positives = nonZero.filter(([, d]) => d > 0n).sort((a, b) => (a[1] > b[1] ? -1 : 1));

    if (negatives.length === 0 || positives.length === 0) return null;

    const [tokenIn, deltaIn] = negatives[0];
    const [tokenOut] = positives[0];

    logger.info(
      { tokenIn, tokenOut, deltas: nonZero.length, txHash: args.tx.hash },
      "multi-hop swap detected (using largest deltas)",
    );

    return {
      intent: {
        kind: "swap",
        chainId: BASE_CHAIN_ID,
        leaderTxHash: args.tx.hash,
        leaderFrom: normalizeAddress(args.tx.from),
        to: normalizeAddress(args.tx.to),
        tokenIn,
        tokenOut,
        amountIn: -deltaIn,
      },
      confidence: "medium",
      dexName,
    };
  }

  return null;
}
