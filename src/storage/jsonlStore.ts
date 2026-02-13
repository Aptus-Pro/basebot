import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export type BotEvent =
  | { ts: string; type: "dry_run"; leaderTxHash: string; reason: string }
  | { ts: string; type: "skip"; leaderTxHash: string; reason: string }
  | { ts: string; type: "submitted"; leaderTxHash: string; followerTxHash: string }
  | { ts: string; type: "error"; leaderTxHash: string; stage: string; message: string };

/**
 * JSONL event store with:
 * - Atomic writes (write-to-temp + rename = POSIX atomic)
 * - Idempotency (dedup by leaderTxHash)
 * - Corrupted line recovery
 */
export class JsonlStore {
  private readonly filePath: string;
  private readonly seenLeaderTxs = new Set<string>();
  private allEvents: BotEvent[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const data = await fs.readFile(this.filePath, "utf8");
      let corruptedLines = 0;
      for (const line of data.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const evt = JSON.parse(trimmed) as BotEvent;
          this.allEvents.push(evt);
          const leaderTxHash = (evt as any).leaderTxHash;
          if (
            (evt as any).type !== "dry_run" &&
            typeof leaderTxHash === "string" &&
            leaderTxHash.startsWith("0x")
          ) {
            this.seenLeaderTxs.add(leaderTxHash);
          }
        } catch {
          corruptedLines++;
        }
      }
      if (corruptedLines > 0) {
        // Auto-repair: rewrite file without corrupted lines
        await this.rewriteClean();
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  hasLeaderTx(leaderTxHash: string): boolean {
    return this.seenLeaderTxs.has(leaderTxHash);
  }

  /**
   * Append an event using atomic write strategy:
   * 1. Write full content + new event to temp file
   * 2. Rename temp → target (atomic on POSIX)
   * This prevents corrupted partial writes on crash.
   */
  async append(event: BotEvent) {
    if (event.type !== "dry_run") this.seenLeaderTxs.add(event.leaderTxHash);
    this.allEvents.push(event);

    const content = this.allEvents.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const tmpPath = path.join(
      path.dirname(this.filePath),
      `.tmp-${crypto.randomUUID()}.jsonl`,
    );

    await fs.writeFile(tmpPath, content, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  private async rewriteClean() {
    const content = this.allEvents.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const tmpPath = path.join(
      path.dirname(this.filePath),
      `.tmp-${crypto.randomUUID()}.jsonl`,
    );
    await fs.writeFile(tmpPath, content, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  /** Get events for analytics / PnL tracking */
  getEvents(): ReadonlyArray<BotEvent> {
    return this.allEvents;
  }

  /** Count submitted trades (for rate limiting) */
  getSubmittedCount(sinceMs: number): number {
    const cutoff = new Date(Date.now() - sinceMs).toISOString();
    return this.allEvents.filter((e) => e.type === "submitted" && e.ts >= cutoff).length;
  }
}
