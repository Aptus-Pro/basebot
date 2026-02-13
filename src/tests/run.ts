import { applySlippageBps } from "../core/utils.js";
import { decodeLeaderSwapFromReceipt } from "../decoder/receiptDecoder.js";
import { Interface, getAddress } from "ethers";
import { BASE_USDC } from "../core/base.js";
import { CircuitBreaker } from "../policy/circuitBreaker.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function testApplySlippageBps() {
  assert(applySlippageBps(1000n, 50) === 995n, "50 bps");
  assert(applySlippageBps(1000n, 100) === 990n, "100 bps");
  assert(applySlippageBps(1000n, 10_000) === 0n, "10000 bps");
  console.log("  ✓ applySlippageBps");
}

function testReceiptDecoder() {
  const leader = getAddress("0x00000000000000000000000000000000000000a1");
  const tokenIn = getAddress("0x00000000000000000000000000000000000000b1");
  const tokenOut = getAddress("0x00000000000000000000000000000000000000c1");
  // Must use a known DEX router for the whitelist check
  const router = getAddress("0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD"); // Uniswap Universal Router

  const iface = new Interface(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const ev1 = iface.encodeEventLog("Transfer", [leader, router, 123n]);
  const ev2 = iface.encodeEventLog("Transfer", [router, leader, 456n]);

  const receipt = {
    logs: [
      { address: tokenIn, topics: ev1.topics, data: ev1.data },
      { address: tokenOut, topics: ev2.topics, data: ev2.data },
    ],
  } as any;

  const tx = {
    hash: "0x" + "bb".repeat(32),
    from: leader,
    to: router,
  } as any;

  const decoded = decodeLeaderSwapFromReceipt({ leaderAddress: leader, tx, receipt });
  assert(decoded?.intent.kind === "swap", "decoded swap");
  assert(decoded?.intent.tokenIn === tokenIn, "tokenIn");
  assert(decoded?.intent.tokenOut === tokenOut, "tokenOut");
  assert(decoded?.intent.amountIn === 123n, "amountIn");
  assert(decoded?.intent.leaderTxHash === tx.hash, "hash");
  console.log("  ✓ receiptDecoder");
}

function testCircuitBreakerRateLimit() {
  const mockAlerter = { send: async () => { } };
  const cb = new CircuitBreaker({ dailyLossLimitUsd: 100, maxTradesPerHour: 3 }, mockAlerter);

  // First 3 trades should be allowed
  for (let i = 0; i < 3; i++) {
    assert(cb.canTrade().allowed === true, `trade ${i + 1} should be allowed`);
    cb.recordTradeAttempt();
  }

  // 4th should be blocked
  const result = cb.canTrade();
  assert(result.allowed === false, "4th trade should be blocked");
  assert(result.reason?.includes("exceeded"), "should mention rate limit");
  console.log("  ✓ circuitBreaker rate limit");
}

async function testCircuitBreakerLossLimit() {
  const alerts: string[] = [];
  const mockAlerter = { send: async (_l: any, msg: string) => { alerts.push(msg); } };
  const cb = new CircuitBreaker({ dailyLossLimitUsd: 50, maxTradesPerHour: 100 }, mockAlerter);

  assert(cb.isPaused === false, "should not be paused initially");
  await cb.recordTrade(-30);
  assert(cb.isPaused === false, "should not be paused at -30");
  await cb.recordTrade(-25);
  assert(cb.isPaused === true, "should be paused after -55 total");
  assert(alerts.length > 0, "should have sent an alert");

  cb.resume();
  assert(cb.isPaused === false, "should resume");
  console.log("  ✓ circuitBreaker loss limit");
}

async function run() {
  console.log("Running tests...\n");

  testApplySlippageBps();
  testReceiptDecoder();
  testCircuitBreakerRateLimit();
  await testCircuitBreakerLossLimit();

  console.log("\n✅ All tests passed");
}

run().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exitCode = 1;
});
