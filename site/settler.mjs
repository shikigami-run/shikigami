// SHIKIGAMI settler: charges compute that already ran to the on-chain ShikigamiVault (settleMany).
// Runs as its own process so the EVM key never sits inside the sandbox node.
//   SHIKI_DATA        node data dir (shares ledger.db with the node, WAL mode)
//   SHIKI_CHAIN_RPC   Robinhood Chain RPC
//   SHIKI_VAULT       ShikigamiVault address
//   SHIKI_SETTLER_KEY file holding the node wallet private key (the vault's `node`)
//   SHIKI_SETTLE_MIN  smallest amount worth a transaction (default 0.05 USDG); an account with a refund pending is settled at any amount
//   SHIKI_SETTLE_EVERY seconds between routine runs (default 600); refund-pending accounts are checked every 20 s, and right
//                      away when the node records a RefundRequested (ledger meta `settle:wake`, polled every 3 s)
//   SHIKI_SETTLER_MIN_ETH  warn when the settler wallet holds less ETH than this for gas (default 0.0005)
//
// Money safety:
//   - every row gets a unique `usage` id that the vault settles at most once. The row is written to the ledger
//     (settle_pending) BEFORE the transaction is sent, so a crash, an RPC error or a lost receipt never charges twice:
//     the next run asks the vault whether that usage was settled and either books it or sends it again with the same id;
//   - each amount is clamped to the account's on-chain balance and what is left of its daily cap (by the vault's own day);
//   - settleMany skips a row the vault refuses (SettleSkipped) instead of reverting, so one bad row never blocks the rest.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ethers } from "ethers";
import { openLedger } from "../server/ledger.js";

const env = process.env;
export const ABI = [
  "function settleMany(bytes20[] accts, uint256[] amounts, bytes32[] usage)",
  "function accounts(bytes20) view returns (uint128 balance, address payer, uint64 refundAt, uint128 refundAmount, uint64 day, uint128 settledToday)",
  "function dailyCap() view returns (uint128)",
  "function usedUsage(bytes32) view returns (bool)",
  "function node() view returns (address)",
];
const stamp = (s) => console.log(new Date().toISOString(), s);
const lesser = (...xs) => xs.reduce((a, b) => (b < a ? b : a));

/** Rejects after `ms` (the underlying promise keeps running; everything it does is idempotent by usage id). */
function within(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms); })]).finally(() => clearTimeout(t));
}

export function createSettler({ ledger, vault, wallet, contract = null, provider = null, min = 50_000n, batch = 20,
  sendMs = 60_000, waitMs = 120_000, stuckMs = 10 * 60_000, lowEth = ethers.parseEther("0.0005"), log = stamp }) {
  const c = contract || new ethers.Contract(vault, ABI, wallet);
  const chain = provider || wallet?.provider || c.runner?.provider;
  let busy = false, busySince = 0, again = false, cap = null, lastLow = 0;

  /** Books what the chain already did with every pending row; returns the rows that must be (re)sent with their usage id. */
  async function reconcile() {
    const resend = [];
    for (const p of ledger.pendingSettlements()) {
      // receipt first, then usedUsage: if the receipt exists, usedUsage (read later) is final for that transaction
      const rc = p.tx ? await chain.getTransactionReceipt(p.tx).catch(() => null) : null;
      if (await c.usedUsage(p.usage)) { ledger.pendingDone(p.usage, p.tx); continue; }
      if (rc) { ledger.pendingDropped(p.usage); log(`settle row ${p.account.slice(0, 10)} ${p.amount} was refused by the vault (tx ${p.tx.slice(0, 12)}); it is due again`); continue; }
      if (!p.tx || !p.sent || Date.now() - p.sent > waitMs) resend.push(p);   // never sent, or lost: same usage again
    }
    return resend;
  }

  async function run(urgentOnly = false) {
    if (busy) {
      if (Date.now() - busySince < stuckMs) { again = again || urgentOnly; return 0; }
      log("settle: the previous run is stuck, starting a new one (pending rows are idempotent)");
    }
    busy = true; busySince = Date.now();
    try {
      const resend = await reconcile();
      cap ??= BigInt(await c.dailyCap());
      const today = BigInt(Math.floor(Number((await chain.getBlock("latest")).timestamp) / 86400));
      // rows already in flight count against the on-chain balance and the cap until they are booked
      const inflight = new Map();
      for (const p of ledger.pendingSettlements()) inflight.set(p.account, (inflight.get(p.account) || 0n) + p.amount);
      const pick = resend.map((p) => ({ account: p.account, amount: p.amount, usage: p.usage, old: true }));
      for (const r of ledger.unsettled(100)) {
        if (pick.length >= batch) break;
        if (urgentOnly && !r.frozen) continue;
        if (!r.frozen && r.amount < min) continue;
        const oc = await c.accounts(r.account);
        const used = inflight.get(r.account) || 0n;
        const capLeft = cap - (BigInt(oc.day) === today ? BigInt(oc.settledToday) : 0n) - used;
        const amt = lesser(r.amount, BigInt(oc.balance) - used, capLeft);
        if (amt <= 0n) continue;   // nothing left on chain for it today; the rest waits for tomorrow's cap (or is written off by a refund)
        if (amt < r.amount) log(`settle ${r.account.slice(0, 10)}: clamped ${r.amount} to ${amt} (on-chain balance / daily cap)`);
        pick.push({ account: r.account, amount: amt, usage: ethers.hexlify(ethers.randomBytes(32)) });
        inflight.set(r.account, used + amt);
      }
      if (!pick.length) return 0;
      ledger.addPending(pick.filter((p) => !p.old));          // written before sending: a crash from here on is reconciled
      const usages = pick.map((p) => p.usage);
      const tx = await within(c.settleMany(pick.map((p) => p.account), pick.map((p) => p.amount), usages), sendMs, "sending the settle transaction");
      ledger.pendingSent(usages, tx.hash);
      await within(tx.wait(), waitMs, `waiting for ${tx.hash}`).catch((e) => log("settle: " + (e.shortMessage || e.message)));
      let n = 0, sum = 0n;
      for (const p of pick) {
        if (await c.usedUsage(p.usage)) { if (ledger.pendingDone(p.usage, tx.hash)) { n++; sum += p.amount; } }
      }
      // rows not settled stay pending: the next run books them, drops them (refused) or sends them again
      log(`settled ${n}/${pick.length} row(s), ${ethers.formatUnits(sum, 6)} USDG, tx ${tx.hash}`);
      return n;
    } catch (e) { log("settle: " + (e.shortMessage || e.message)); return 0; }
    finally {
      busy = false;
      await checkGas().catch(() => {});
      if (again) { again = false; setTimeout(() => run(true), 0); }
    }
  }

  /** Warns (once an hour) when the settler cannot pay gas much longer; the value is kept in ledger meta for status pages. */
  async function checkGas() {
    if (!wallet?.address || !chain?.getBalance) return null;
    const bal = await chain.getBalance(wallet.address);
    ledger.setMeta("settler:eth", ethers.formatEther(bal));
    ledger.setMeta("settler:low", bal < lowEth ? 1 : 0);
    if (bal < lowEth && Date.now() - lastLow > 3600_000) { lastLow = Date.now(); log(`WARNING: settler ${wallet.address} has only ${ethers.formatEther(bal)} ETH for gas; top it up or settlements stop`); }
    return bal;
  }
  return { run, reconcile, checkGas };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("settler.mjs")) {
  const ledger = openLedger(join(resolve(env.SHIKI_DATA || "data"), "ledger.db"));
  const provider = new ethers.JsonRpcProvider(env.SHIKI_CHAIN_RPC || "https://rpc.mainnet.chain.robinhood.com");
  const pk = readFileSync(env.SHIKI_SETTLER_KEY, "utf8").trim();
  const wallet = new ethers.Wallet(pk, provider);
  const vault = env.SHIKI_VAULT;
  const onNode = await new ethers.Contract(vault, ABI, provider).node();
  if (onNode.toLowerCase() !== wallet.address.toLowerCase()) stamp(`warning: this key ${wallet.address} is not the vault's node ${onNode}; settles will revert`);
  const s = createSettler({ ledger, vault, wallet, min: ethers.parseUnits(env.SHIKI_SETTLE_MIN || "0.05", 6),
    lowEth: ethers.parseEther(env.SHIKI_SETTLER_MIN_ETH || "0.0005") });
  stamp(`settler ${wallet.address} for vault ${vault}`);
  let wake = ledger.meta("settle:wake");
  setInterval(() => { const w = ledger.meta("settle:wake"); if (w !== wake) { wake = w; s.run(true); } }, 3_000);
  setInterval(() => s.run(true), 20_000);
  setInterval(() => s.run(false), Number(env.SHIKI_SETTLE_EVERY || 600) * 1000);
  s.run(false);
}
