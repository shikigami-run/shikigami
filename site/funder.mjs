// SHIKIGAMI funder: every hour, sends a slice of the USDG it holds into the Kuil (fund()), where it is split
// across everyone staking $SHIKI as Reiryoku. Runs as its own process with its own key, like the settler.
//   SHIKI_CHAIN_RPC   Robinhood Chain RPC (falls back to SHIKI_CHAIN_RPC)
//   SHIKI_KUIL        Kuil address (written by the owner panel after the deploy)
//   SHIKI_USDG        USDG address
//   SHIKI_FUNDER_KEY  file holding the funder wallet's private key
//   SHIKI_FUND_EVERY  seconds between fundings (default 3600)
//   SHIKI_FUND_SPREAD each funding sends 1/SPREAD of the balance, so one top-up drips out over about a day (default 24)
//   SHIKI_FUND_MIN    smallest funding worth a transaction, in USDG (default 0.05)
//   SHIKI_FUND_LOG    JSON file the site reads for the public log (default <data>/funder.json)
//
// Money safety: the funder can only call fund(); USDG it sends is locked in the Kuil and leaves only as REI that
// holders burn for compute or AI. The owner tops the funder up with USDG (part of the token's trading fees).
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { ethers } from "ethers";

export const KUIL_ABI = [
  "function fund(uint256 amount)",
  "function totalStaked() view returns (uint256)",
  "function totalFunded() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function totalOwed() view returns (uint256)",
  "function totalToCompute() view returns (uint256)",
  "function totalToAI() view returns (uint256)",
  "function fundings() view returns (uint256)",
  "function queued() view returns (uint256)",
  "function shiki() view returns (address)",
  "function solvency() view returns (uint256 backing, uint256 supply, uint256 owed, uint256 queuedNow)",
  "event Funded(address indexed from, uint256 amount, uint256 distributed, uint256 totalStaked, uint256 indexed n)",
];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"];
const stamp = (s) => console.log(new Date().toISOString(), s);

/** One funding step. Pure enough to test: pass contracts that look like ethers contracts. */
export async function fundOnce({ usdg, kuil, from, spread = 24n, min = 50_000n }) {
  const bal = BigInt(await usdg.balanceOf(from));
  if (bal < min) return { skipped: "balance below minimum", balance: bal };
  let amount = bal / BigInt(spread);
  if (amount < min) amount = bal < min * 2n ? bal : min;   // small balances go out in minimum-size steps, the last one whole
  const kaddr = await kuil.getAddress();
  if (BigInt(await usdg.allowance(from, kaddr)) < amount) await (await usdg.approve(kaddr, ethers.MaxUint256)).wait();
  const tx = await kuil.fund(amount);
  const rc = await tx.wait();
  return { amount, tx: tx.hash, block: rc.blockNumber, balance: bal - amount };
}

function saveLog(file, entry) {
  let log = { fundings: [] };
  try { log = JSON.parse(readFileSync(file, "utf8")); } catch {}
  log.fundings = [entry, ...(log.fundings || [])].slice(0, 200);
  log.updated = new Date().toISOString();
  const tmp = file + ".tmp"; writeFileSync(tmp, JSON.stringify(log, null, 1)); renameSync(tmp, file);
}

async function main() {
  const env = process.env;
  const rpc = env.SHIKI_CHAIN_RPC || env.SHIKI_CHAIN_RPC, kuilAddr = env.SHIKI_KUIL, usdgAddr = env.SHIKI_USDG || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
  if (!rpc || !kuilAddr || !env.SHIKI_FUNDER_KEY) { stamp("funder idle: SHIKI_CHAIN_RPC, SHIKI_KUIL and SHIKI_FUNDER_KEY are needed"); setInterval(() => {}, 1 << 30); return; }
  const provider = new ethers.JsonRpcProvider(rpc, undefined, { staticNetwork: true });
  const wallet = new ethers.Wallet(readFileSync(env.SHIKI_FUNDER_KEY, "utf8").trim(), provider);
  const usdg = new ethers.Contract(usdgAddr, ERC20, wallet), kuil = new ethers.Contract(kuilAddr, KUIL_ABI, wallet);
  const every = Number(env.SHIKI_FUND_EVERY || 3600) * 1000, spread = BigInt(env.SHIKI_FUND_SPREAD || 24);
  const min = ethers.parseUnits(env.SHIKI_FUND_MIN || "0.05", 6), logFile = env.SHIKI_FUND_LOG || "funder.json";
  stamp(`funder ${wallet.address} for Kuil ${kuilAddr}, every ${every / 1000} s, 1/${spread} of the balance`);
  const run = async () => {
    try {
      const eth = await provider.getBalance(wallet.address);
      if (eth < ethers.parseEther("0.0003")) stamp(`WARNING: funder ${wallet.address} has only ${ethers.formatEther(eth)} ETH for gas`);
      const r = await fundOnce({ usdg, kuil, from: wallet.address, spread, min });
      if (r.skipped) { stamp(`no funding: ${r.skipped} (${ethers.formatUnits(r.balance, 6)} USDG)`); return; }
      const staked = await kuil.totalStaked();
      saveLog(logFile, { at: new Date().toISOString(), amount: ethers.formatUnits(r.amount, 6), tx: r.tx, block: r.block, staked: ethers.formatUnits(staked, 18) });
      stamp(`funded ${ethers.formatUnits(r.amount, 6)} USDG · tx ${r.tx} · ${ethers.formatUnits(r.balance, 6)} USDG left`);
    } catch (e) { stamp(`funding failed: ${e.shortMessage || e.message}`); }
  };
  await run(); setInterval(run, every);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("funder.mjs")) main();
