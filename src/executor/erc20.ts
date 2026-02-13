import { Contract, Wallet, getAddress, MaxUint256 } from "ethers";

const erc20Abi = [
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
];

export async function getBalance(args: {
  token: string;
  account: string;
  signer: Wallet;
}): Promise<bigint> {
  const contract = new Contract(getAddress(args.token), erc20Abi, args.signer.provider);
  return (await contract.balanceOf(getAddress(args.account))) as bigint;
}

export async function getAllowance(args: {
  token: string;
  owner: string;
  spender: string;
  signer: Wallet;
}): Promise<bigint> {
  const contract = new Contract(getAddress(args.token), erc20Abi, args.signer.provider);
  return (await contract.allowance(getAddress(args.owner), getAddress(args.spender))) as bigint;
}

export async function ensureAllowance(args: {
  token: string;
  owner: string;
  spender: string;
  amount: bigint;
  signer: Wallet;
  approveMax?: boolean;
}): Promise<void> {
  const token = getAddress(args.token);
  const owner = getAddress(args.owner);
  const spender = getAddress(args.spender);

  const contract = new Contract(token, erc20Abi, args.signer);
  const allowance = (await contract.allowance(owner, spender)) as bigint;
  if (allowance >= args.amount) return;

  if (allowance > 0n) {
    const tx0 = await contract.approve(spender, 0n);
    await tx0.wait(1);
  }

  const approveAmount = args.approveMax ? MaxUint256 : args.amount;
  const tx1 = await contract.approve(spender, approveAmount);
  await tx1.wait(1);
}
