import { JsonRpcProvider, TransactionReceipt, Wallet, getAddress, parseUnits } from "ethers";
import { logger } from "../core/logger.js";
import { Quote } from "../core/types.js";
import { ensureAllowance, getBalance } from "./erc20.js";
import { Alerter } from "../core/alerter.js";

export type ExecutionResult =
  | { status: "dry_run"; reason: string }
  | { status: "submitted"; txHash: string; receipt?: TransactionReceipt }
  | { status: "skipped"; reason: string };

export type ExecutionEngineConfig = {
  provider: JsonRpcProvider;
  wallet: Wallet;
  dryRun: boolean;
  maxGasPriceGwei: number;
  approveMax: boolean;
  alerter: Alerter;
};

/**
 * Execution engine with:
 * - Balance pre-check (ERC20 + ETH for gas)
 * - Gas price guard (skips if gas too high)
 * - Execution mutex (only one trade at a time)
 * - Simulation with revert-reason parsing
 * - Nonce management with reset on error
 * - Retry logic (3 attempts)
 */
export class ExecutionEngine {
  private readonly provider: JsonRpcProvider;
  private readonly wallet: Wallet;
  private dryRun: boolean;
  private maxGasPriceGwei: number;
  private readonly approveMax: boolean;
  private readonly alerter: Alerter;
  private nextNonce?: number;
  private executionLock = false;

  constructor(config: ExecutionEngineConfig) {
    this.provider = config.provider;
    this.wallet = config.wallet;
    this.dryRun = config.dryRun;
    this.maxGasPriceGwei = config.maxGasPriceGwei;
    this.approveMax = config.approveMax;
    this.alerter = config.alerter;
  }

  /** Update mutable settings (called before each trade with latest runtime config) */
  updateSettings(settings: { dryRun: boolean; maxGasPriceGwei: number }) {
    this.dryRun = settings.dryRun;
    this.maxGasPriceGwei = settings.maxGasPriceGwei;
  }

  private async acquireLock(): Promise<boolean> {
    if (this.executionLock) return false;
    this.executionLock = true;
    return true;
  }

  private releaseLock() {
    this.executionLock = false;
  }

  private async getNonce(): Promise<number> {
    if (this.nextNonce === undefined) {
      this.nextNonce = await this.provider.getTransactionCount(this.wallet.address, "pending");
    }
    const n = this.nextNonce;
    this.nextNonce += 1;
    return n;
  }

  private async resetNonce() {
    this.nextNonce = await this.provider.getTransactionCount(this.wallet.address, "pending");
  }

  async executeQuote(args: { quote: Quote; tokenIn: string }): Promise<ExecutionResult> {
    if (this.dryRun) return { status: "dry_run", reason: "DRY_RUN enabled" };

    // --- Execution Mutex ---
    if (!await this.acquireLock()) {
      return { status: "skipped", reason: "another trade is in progress" };
    }

    try {
      return await this.doExecute(args);
    } finally {
      this.releaseLock();
    }
  }

  private async doExecute(args: { quote: Quote; tokenIn: string }): Promise<ExecutionResult> {
    // --- Gas Price Guard ---
    const feeData = await this.provider.getFeeData();
    const maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
    const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas ?? 1n;

    const maxGasPriceWei = parseUnits(this.maxGasPriceGwei.toString(), "gwei");
    if (maxFeePerGas > maxGasPriceWei) {
      const reason = `gas too high: ${(Number(maxFeePerGas) / 1e9).toFixed(2)} gwei > ${this.maxGasPriceGwei} gwei limit`;
      logger.warn({ maxFeePerGas: maxFeePerGas.toString(), limit: maxGasPriceWei.toString() }, reason);
      await this.alerter.send("warn", `Trade skipped: ${reason}`);
      return { status: "skipped", reason };
    }

    // --- Balance Pre-Check ---
    const tokenBalance = await getBalance({
      token: args.tokenIn,
      account: this.wallet.address,
      signer: this.wallet,
    });
    if (tokenBalance < args.quote.amountIn) {
      const reason = `insufficient balance: have ${tokenBalance.toString()}, need ${args.quote.amountIn.toString()}`;
      logger.warn(reason);
      await this.alerter.send("warn", `Trade skipped: ${reason}`);
      return { status: "skipped", reason };
    }

    const ethBalance = await this.provider.getBalance(this.wallet.address);
    const minEthForGas = parseUnits("0.001", "ether"); // ~0.001 ETH minimum for gas
    if (ethBalance < minEthForGas) {
      const reason = `insufficient ETH for gas: ${ethBalance.toString()} wei`;
      logger.warn(reason);
      await this.alerter.send("critical", `LOW ETH BALANCE: ${reason}`);
      return { status: "skipped", reason };
    }

    // --- Allowance ---
    const spender = args.quote.allowanceTarget ?? args.quote.to;
    await ensureAllowance({
      token: args.tokenIn,
      owner: this.wallet.address,
      spender,
      amount: args.quote.amountIn,
      signer: this.wallet,
      approveMax: this.approveMax,
    });

    const baseTx = {
      to: getAddress(args.quote.to),
      data: args.quote.calldata,
      value: args.quote.value,
      from: this.wallet.address,
    };

    const estimatedGas = await this.provider.estimateGas(baseTx);
    const gasLimit = ((estimatedGas * 12n) / 10n) + 25_000n;

    const txRequest = {
      ...baseTx,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      nonce: await this.getNonce(),
      chainId: (await this.provider.getNetwork()).chainId,
      type: 2,
    } as const;

    // --- Simulation with Revert Parsing ---
    try {
      await this.provider.call(txRequest);
    } catch (err) {
      await this.resetNonce();
      const revertReason = this.parseRevertReason(err);
      logger.warn({ revertReason, err }, "simulation reverted");
      await this.alerter.send("warn", `Simulation reverted: ${revertReason}`);
      throw new Error(`simulation reverted: ${revertReason}`);
    }

    // --- Send with Retry ---
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const tx = await this.wallet.sendTransaction(txRequest);
        logger.info({ txHash: tx.hash, attempt }, "swap submitted");
        await this.alerter.send("info", `Swap submitted: ${tx.hash} (attempt ${attempt})`);
        const receipt = await tx.wait(1);

        if (receipt && receipt.status === 0) {
          logger.warn({ txHash: tx.hash }, "swap reverted on-chain");
          await this.alerter.send("warn", `Swap reverted on-chain: ${tx.hash}`);
        }

        return { status: "submitted", txHash: tx.hash, receipt: receipt ?? undefined };
      } catch (err) {
        const msg = String((err as any)?.message ?? err);
        logger.warn({ err, attempt }, "swap send failed");
        if (msg.toLowerCase().includes("nonce")) {
          await this.resetNonce();
        }
        if (attempt === 3) {
          await this.alerter.send("critical", `Swap failed after 3 attempts: ${msg}`);
          throw err;
        }
      }
    }

    throw new Error("unreachable");
  }

  private parseRevertReason(err: unknown): string {
    const msg = String((err as any)?.message ?? err);
    // Try to extract revert reason from various error formats
    const reasonMatch = msg.match(/reason="([^"]+)"/);
    if (reasonMatch) return reasonMatch[1];

    const revertMatch = msg.match(/reverted with reason string '([^']+)'/);
    if (revertMatch) return revertMatch[1];

    const errorMatch = msg.match(/execution reverted: (.+)/i);
    if (errorMatch) return errorMatch[1];

    if (msg.includes("INSUFFICIENT_OUTPUT_AMOUNT")) return "insufficient output amount";
    if (msg.includes("EXPIRED")) return "transaction expired";
    if (msg.includes("STF")) return "safe transfer failed";
    if (msg.toLowerCase().includes("out of gas")) return "out of gas";

    return msg.slice(0, 200);
  }
}
