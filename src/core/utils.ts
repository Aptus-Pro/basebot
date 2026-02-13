export function applySlippageBps(amount: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.floor(slippageBps));
  if (bps <= 0n) return amount;
  if (bps >= 10_000n) return 0n;
  return (amount * (10_000n - bps)) / 10_000n;
}

export function safeBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && value.trim() !== "") return BigInt(value);
  throw new Error("Unable to convert to bigint");
}

