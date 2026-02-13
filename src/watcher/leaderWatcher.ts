import { JsonRpcProvider, WebSocketProvider, TransactionResponse, getAddress } from "ethers";
import { decodeLeaderSwapFromReceipt } from "../decoder/receiptDecoder.js";
import { TradeIntent } from "../core/types.js";
import { logger } from "../core/logger.js";

export type LeaderWatcherHandlers = {
  onTradeIntent: (intent: TradeIntent) => Promise<void> | void;
};

/**
 * Block-based leader watcher with:
 * - WebSocket support (fallback to HTTP polling)
 * - Concurrency lock (max 1 onBlock at a time)
 * - Block-gap detection and backfill
 * - Dedup via seenTxs map with auto-pruning
 */
export class LeaderWatcher {
  private readonly httpProvider: JsonRpcProvider;
  private readonly wsProvider?: WebSocketProvider;
  private leaderAddress: string;
  private readonly handlers: LeaderWatcherHandlers;
  private readonly seenTxs = new Map<string, number>();
  private unsubscribe?: () => void;
  private lastProcessedBlock = 0;
  private processing = false;
  private pendingBlock?: number;

  constructor(args: {
    provider: JsonRpcProvider;
    wsProvider?: WebSocketProvider;
    leaderAddress: string;
    handlers: LeaderWatcherHandlers;
  }) {
    this.httpProvider = args.provider;
    this.wsProvider = args.wsProvider;
    this.leaderAddress = getAddress(args.leaderAddress);
    this.handlers = args.handlers;
  }

  /** Change the leader address at runtime */
  setLeader(address: string) {
    this.leaderAddress = getAddress(address);
    this.seenTxs.clear();
    logger.info({ leader: this.leaderAddress }, "leader address updated");
  }

  /** Get current leader address */
  getLeader(): string {
    return this.leaderAddress;
  }

  start() {
    const provider = this.wsProvider ?? this.httpProvider;
    const label = this.wsProvider ? "ws" : "http";

    const listener = async (blockNumber: number) => {
      await this.enqueueBlock(blockNumber);
    };

    provider.on("block", listener);
    this.unsubscribe = () => provider.off("block", listener);
    logger.info({ transport: label, leader: this.leaderAddress }, "leader watcher started");

    // WebSocket reconnect handling
    if (this.wsProvider) {
      const ws = this.wsProvider.websocket as any;
      if (typeof ws?.addEventListener === "function") {
        ws.addEventListener("close", () => {
          logger.warn("websocket closed, falling back to http polling");
          this.stop();
          const httpListener = async (blockNumber: number) => {
            await this.enqueueBlock(blockNumber);
          };
          this.httpProvider.on("block", httpListener);
          this.unsubscribe = () => this.httpProvider.off("block", httpListener);
        });
      }
    }
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /**
   * Concurrency lock: only one onBlock runs at a time.
   * If a new block arrives while processing, we store it and process after.
   * Also handles block gaps (backfills missed blocks).
   */
  private async enqueueBlock(blockNumber: number): Promise<void> {
    if (this.processing) {
      // Store latest pending block, will be processed after current finishes
      this.pendingBlock = blockNumber;
      return;
    }

    this.processing = true;
    try {
      // Detect and backfill block gaps
      if (this.lastProcessedBlock > 0 && blockNumber > this.lastProcessedBlock + 1) {
        const gap = blockNumber - this.lastProcessedBlock - 1;
        logger.warn({ gap, from: this.lastProcessedBlock + 1, to: blockNumber - 1 }, "block gap detected, backfilling");
        for (let b = this.lastProcessedBlock + 1; b < blockNumber; b++) {
          await this.processBlock(b);
        }
      }

      await this.processBlock(blockNumber);
      this.lastProcessedBlock = blockNumber;
    } catch (err) {
      logger.error({ err, blockNumber }, "onBlock error");
    } finally {
      this.processing = false;

      // Process any block that arrived while we were busy
      if (this.pendingBlock !== undefined) {
        const next = this.pendingBlock;
        this.pendingBlock = undefined;
        // Only process if newer than what we already processed
        if (next > this.lastProcessedBlock) {
          await this.enqueueBlock(next);
        }
      }
    }
  }

  private markSeen(txHash: string, blockNumber: number) {
    this.seenTxs.set(txHash, blockNumber);
    const minBlockToKeep = blockNumber - 256;
    for (const [hash, bn] of this.seenTxs.entries()) {
      if (bn < minBlockToKeep) this.seenTxs.delete(hash);
    }
  }

  private alreadySeen(txHash: string): boolean {
    return this.seenTxs.has(txHash);
  }

  private async processBlock(blockNumber: number) {
    const block = await this.httpProvider.getBlock(blockNumber, true);
    if (!block) return;
    const txs = (block.transactions as unknown as TransactionResponse[]) ?? [];

    const leaderTxs = txs.filter((tx) => {
      if (!tx?.from) return false;
      try {
        return getAddress(tx.from) === this.leaderAddress;
      } catch {
        return false;
      }
    });

    for (const tx of leaderTxs) {
      if (this.alreadySeen(tx.hash)) continue;
      const receipt = await this.httpProvider.getTransactionReceipt(tx.hash);
      if (!receipt) continue;
      this.markSeen(tx.hash, blockNumber);

      const decoded = decodeLeaderSwapFromReceipt({
        leaderAddress: this.leaderAddress,
        tx,
        receipt,
      });
      if (!decoded) continue;

      await this.handlers.onTradeIntent(decoded.intent);
    }
  }
}
