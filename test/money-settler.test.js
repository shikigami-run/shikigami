// Settler against an in-memory ShikigamiVault that follows the contract's rules (balance, per-day cap by block day,
// unique usage ids, settleMany skipping refused rows). No chain needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openLedger } from "../server/ledger.js";
import { createSettler } from "../site/settler.mjs";

const U = (n) => BigInt(Math.round(n * 1e6));
let k = 0;

function fakeVault({ cap = U(5), now = () => Date.now() } = {}) {
  const accounts = new Map(), used = new Set(), receipts = new Map();
  let nonce = 0;
  const acc = (a) => { if (!accounts.has(a)) accounts.set(a, { balance: 0n, day: 0n, settledToday: 0n }); return accounts.get(a); };
  const today = () => BigInt(Math.floor(now() / 864e5));
  const v = {
    state: accounts, used, sends: 0, waitMode: "ok", gas: 10n ** 18n,
    deposit: (a, amt) => { acc(a).balance += amt; },
    async dailyCap() { return cap; },
    async usedUsage(u) { return used.has(u); },
    async accounts(a) { const x = acc(a); return { balance: x.balance, payer: "0x", refundAt: 0n, refundAmount: 0n, day: x.day, settledToday: x.settledToday }; },
    async settleMany(accts, amounts, usage) {
      v.sends++;
      const hash = "0x" + (++nonce).toString(16).padStart(64, "0");
      for (let i = 0; i < accts.length; i++) {
        const a = acc(accts[i]), amt = amounts[i], d = today();
        const st = a.day === d ? a.settledToday : 0n;
        if (amt === 0n || used.has(usage[i]) || amt > a.balance || st + amt > cap) continue;   // SettleSkipped
        if (a.day !== d) { a.day = d; a.settledToday = 0n; }
        used.add(usage[i]); a.balance -= amt; a.settledToday += amt;
      }
      receipts.set(hash, { status: 1 });
      const mode = v.waitMode;
      return { hash, wait: () => mode === "throw" ? Promise.reject(new Error("receipt lost")) : mode === "hang" ? new Promise(() => {}) : Promise.resolve({ status: 1 }) };
    },
  };
  const provider = {
    async getBlock() { return { timestamp: Math.floor(now() / 1000) }; },
    async getTransactionReceipt(h) { return receipts.get(h) || null; },
    async getBalance() { return v.gas; },
  };
  return { v, provider };
}
function setup(opts) {
  const ledger = openLedger(":memory:"), { v, provider } = fakeVault(opts), logs = [];
  const s = createSettler({ ledger, vault: "0x" + "c".repeat(40), wallet: { address: "0x" + "d".repeat(40) }, contract: v, provider, min: 0n,
    waitMs: 50, sendMs: 200, log: (x) => logs.push(x) });
  return { ledger, v, s, logs };
}
function used(ledger, v, deposit, paid) {
  const a = "0x" + (++k).toString(16).padStart(40, "b");
  ledger.deposit({ id: "d" + k, account: a, sender: "0x" + "1".repeat(40), amount: deposit, tx: "0xd" + k, block: 1 });
  v.deposit(a, deposit);
  const id = "0x" + (++k).toString(16).padStart(64, "6");
  ledger.openSession({ id, account: a, worker: "shell", rate: 400n, budget: paid, opened: Date.now() });
  ledger.closeSession(id, { closed: Date.now(), seconds: 1, paid, status: "completed", receipt: "{}" });
  return a;
}

test("one row over the daily cap or the balance does not block the others; amounts are clamped", async () => {
  const { ledger, v, s } = setup();
  const a = used(ledger, v, U(10), U(3)), b = used(ledger, v, U(10), U(2)), c = used(ledger, v, U(10), U(1));
  v.state.get(a).day = BigInt(Math.floor(Date.now() / 864e5)); v.state.get(a).settledToday = U(4);   // 1 left of the cap today
  v.state.get(b).balance = U(0.5);                                                                  // a refund landed meanwhile
  assert.equal(await s.run(false), 3);
  assert.equal(ledger.account(a).unsettled, U(2), "clamped to the cap left; the rest waits for tomorrow");
  assert.equal(ledger.account(b).unsettled, U(1.5), "clamped to the on-chain balance");
  assert.equal(ledger.account(c).unsettled, 0n);
  assert.equal(v.state.get(a).settledToday, U(5));
  assert.equal(v.state.get(b).balance, 0n);
});

test("a mined transaction whose receipt is lost is booked once, never charged twice", async () => {
  const { ledger, v, s } = setup();
  const a = used(ledger, v, U(10), U(2));
  v.waitMode = "throw";
  await s.run(false);
  assert.equal(v.state.get(a).balance, U(8), "charged on chain");
  assert.equal(ledger.account(a).unsettled, 0n, "booked from the vault's usedUsage even though wait() threw");
  v.waitMode = "ok";
  assert.equal(await s.run(false), 0);
  assert.equal(v.state.get(a).balance, U(8), "not charged again");
  assert.equal(ledger.settlements(5).length, 1);
});

test("a crash between writing the pending row and sending: resent with the same usage id, charged once", async () => {
  const { ledger, v, s } = setup();
  const a = used(ledger, v, U(10), U(2));
  ledger.addPending([{ usage: "0x" + "ab".repeat(32), account: a, amount: U(2) }]);   // the old process died here
  assert.equal(await s.run(false), 1);
  assert.equal(v.sends, 1); assert.equal(v.state.get(a).balance, U(8));
  assert.equal(ledger.account(a).unsettled, 0n);
  assert.equal(await s.run(false), 0);
  assert.equal(v.state.get(a).balance, U(8));
});

test("a hanging confirmation times out, frees the settler and is reconciled on the next run", async () => {
  const { ledger, v, s, logs } = setup();
  const a = used(ledger, v, U(10), U(1));
  v.waitMode = "hang";
  const t0 = Date.now();
  await s.run(false);
  assert.ok(Date.now() - t0 < 2000, "did not hang");
  assert.ok(logs.some((x) => /timed out/.test(x)));
  v.waitMode = "ok";
  await s.run(false);
  assert.equal(ledger.account(a).unsettled, 0n);
  assert.equal(v.state.get(a).balance, U(9));
});

test("a refused row is dropped and settled again later under a new usage id", async () => {
  const { ledger, v, s } = setup();
  const a = used(ledger, v, U(10), U(1));
  const realSettle = v.settleMany;
  v.settleMany = async (accts, amounts, usage) => { const r = await realSettle(accts, amounts.map(() => U(100)), usage); return r; };  // every row refused
  await s.run(false);
  assert.equal(ledger.account(a).unsettled, U(1));
  v.settleMany = realSettle;
  await s.run(false);   // reconcile drops the refused row and sends a fresh one
  assert.equal(ledger.account(a).unsettled, 0n);
  assert.equal(v.state.get(a).balance, U(9));
});

test("urgent runs settle refund-pending accounts at any amount; low settler gas is warned about", async () => {
  const { ledger, v, s, logs } = setup();
  const a = used(ledger, v, U(10), U(0.001)), b = used(ledger, v, U(10), U(0.002));
  ledger.refundRequested({ id: "rr" + k, account: a, tx: "0xrr" });
  v.gas = 10n ** 12n;
  assert.equal(await s.run(true), 1);
  assert.equal(ledger.account(a).unsettled, 0n);
  assert.equal(ledger.account(b).unsettled, U(0.002), "not urgent");
  assert.ok(logs.some((x) => /WARNING: settler .* ETH/.test(x)));
  assert.equal(ledger.meta("settler:low"), "1");
});
