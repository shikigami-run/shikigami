// Ledger money rules: refunds while sessions run, holder credit once per wallet, one vault per ledger, pending settlements.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openLedger } from "../server/ledger.js";
import { watchDeposits } from "../server/deposits.js";

const U = (n) => BigInt(Math.round(n * 1e6));
let k = 0;
const acct = () => "0x" + (++k).toString(16).padStart(40, "a");
const sid = () => "0x" + (++k).toString(16).padStart(64, "5");
function funded(ledger, amount) {
  const a = acct();
  ledger.deposit({ id: "dep" + k, account: a, sender: "0x" + "1".repeat(40), amount: U(amount), tx: "0xd" + k, block: 1 });
  return a;
}

test("refund executed while a session is still open leaves no phantom balance when it closes", () => {
  const l = openLedger(":memory:");
  const a = funded(l, 1);
  const s = sid();
  l.openSession({ id: s, account: a, worker: "shell", rate: 400n, budget: U(0.5), opened: Date.now() });
  assert.equal(l.account(a).balance, U(0.5));
  l.refundRequested({ id: "rr:" + k, account: a, tx: "0xrr" });
  // nothing was settled in time: the vault refunded all 1 USDG
  l.refunded({ id: "rf:" + k, account: a, amount: U(1), tx: "0xrf" });
  assert.equal(l.account(a).balance, 0n);
  l.closeSession(s, { closed: Date.now(), seconds: 500, paid: U(0.2), status: "completed", receipt: "{}" });
  const x = l.account(a);
  assert.equal(x.balance, 0n, "the unused hold has no USDG behind it any more");
  assert.equal(x.unsettled, 0n, "the charge cannot be settled: the vault paid it out");
  assert.equal(x.held, 0n); assert.equal(x.deficit, 0n);
  assert.equal(l.vaultMoney(), 0n);
});

test("a partial refund while a session runs only writes off what the refund took", () => {
  const l = openLedger(":memory:");
  const a = funded(l, 1);
  const s = sid();
  l.openSession({ id: s, account: a, worker: "shell", rate: 400n, budget: U(0.6), opened: Date.now() });  // balance 0.4, held 0.6
  l.refunded({ id: "rf:" + k, account: a, amount: U(0.5), tx: "0xrf" });                                 // 0.4 balance + 0.1 of the hold
  assert.equal(l.account(a).balance, 0n); assert.equal(l.account(a).deficit, U(0.1));
  l.closeSession(s, { closed: Date.now(), seconds: 500, paid: U(0.2), status: "completed", receipt: "{}" });
  const x = l.account(a);
  assert.equal(x.balance, U(0.3)); assert.equal(x.unsettled, U(0.2)); assert.equal(x.deficit, 0n);
  assert.equal(l.vaultMoney(), U(0.5), "ledger tracks exactly the 0.5 USDG left in the vault");
});

test("a refund request wakes the settler; closing a frozen account's session makes its charge settleable at once", async () => {
  const l = openLedger(":memory:");
  const a = funded(l, 1);
  const s = sid();
  l.openSession({ id: s, account: a, worker: "shell", rate: 400n, budget: U(0.5), opened: Date.now() });
  // the watcher hands the request to the node (main.js wires app.closeAccount here)
  let closed = null;
  const logs = [{ topics: ["0x786435609a12d888f5c81b62ead46eb4b22e5f27ccd77984308509a103c9065c", "0x" + a.slice(2) + "0".repeat(24), "0x" + "0".repeat(64)],
    data: "0x" + "0".repeat(64) + "0".repeat(64), transactionHash: "0x" + "e".repeat(64), logIndex: "0x0", blockNumber: "0x5" }];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, o) => { const b = JSON.parse(o.body); return { json: async () => ({ result: b.method === "eth_blockNumber" ? "0x10" : logs }) }; };
  try {
    const w = watchDeposits({ ledger: l, rpc: "http://x", vault: "0x" + "c".repeat(40), from: 0, confirmations: 0, chunk: 100,
      onRefundRequest: async (acc) => { closed = acc; l.closeSession(s, { closed: Date.now(), seconds: 100, paid: U(0.04), status: "refund", receipt: "{}" }); } });
    await w.scan();
  } finally { globalThis.fetch = realFetch; }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(closed, a, "open sessions of the account are closed on RefundRequested");
  assert.equal(l.account(a).frozen, true);
  assert.match(l.meta("settle:wake"), new RegExp(a));
  const due = l.unsettled(10);
  assert.deepEqual(due.map((r) => [r.account, r.amount, r.frozen]), [[a, U(0.04), true]], "frozen account is due at any amount");
  assert.deepEqual(l.frozenWithOpenSessions(), []);
});

test("holder credit: once per wallet per UTC day, whichever account it is linked to", () => {
  const l = openLedger(":memory:");
  const w = "0x" + "7".repeat(40), x = acct(), y = acct(), z = acct();
  for (const a of [x, y, z]) l.ensure(a, "");
  l.link(w, x);
  assert.equal(l.holderDay(x, U(0.12), "silver"), U(0.12));
  assert.equal(l.holderDay(x, U(0.12), "silver"), 0n, "same account same day");
  l.link(w, y);
  assert.equal(l.holderDay(y, U(0.12), "silver"), 0n, "same wallet relinked to another account");
  l.link(w, z);
  assert.equal(l.holderDay(z, U(0.12), "silver", w), 0n);
  assert.equal(l.account(y).free + l.account(z).free, 0n);
  const other = "0x" + "8".repeat(40); l.link(other, y);
  assert.equal(l.holderDay(y, U(0.12), "silver"), U(0.12), "a different wallet still gets its own credit");
  assert.equal(l.holderDay(acct(), U(0.12), "x"), 0n, "no linked wallet, no holder credit");
});

test("one vault per ledger: switching is refused while vault money is tracked", () => {
  const l = openLedger(":memory:");
  const v1 = "0x" + "1".repeat(40), v2 = "0x" + "2".repeat(40);
  assert.equal(l.bindVault(v1), v1);
  assert.equal(l.bindVault(v1.toUpperCase().replace("0X", "0x")), v1);
  const a = funded(l, 1);
  assert.throws(() => l.bindVault(v2), /still tracks/);
  l.refunded({ id: "rf:" + k, account: a, amount: U(1), tx: "0xrf" });
  assert.equal(l.bindVault(v2), v2, "empty ledger may move to a new vault");
});

test("pending settlements: amounts in flight are not picked twice, and are booked once", () => {
  const l = openLedger(":memory:");
  const a = funded(l, 1), s = sid();
  l.openSession({ id: s, account: a, worker: "shell", rate: 400n, budget: U(0.5), opened: Date.now() });
  l.closeSession(s, { closed: Date.now(), seconds: 100, paid: U(0.3), status: "completed", receipt: "{}" });
  l.addPending([{ usage: "0xu1", account: a, amount: U(0.1) }]);
  assert.equal(l.unsettled(5)[0].amount, U(0.2));
  assert.equal(l.pendingDone("0xu1", "0xtx"), true);
  assert.equal(l.pendingDone("0xu1", "0xtx"), false, "booked once");
  assert.equal(l.account(a).unsettled, U(0.2));
  l.addPending([{ usage: "0xu2", account: a, amount: U(0.2) }]);
  assert.equal(l.unsettled(5).length, 0);
  l.pendingDropped("0xu2");
  assert.equal(l.unsettled(5)[0].amount, U(0.2), "a refused row is due again");
});

test("trialStatus says why no trial was given, without changing anything; delMeta removes a meta row", () => {
  const l = openLedger(":memory:");
  const [a, b, c, d, e] = [acct(), acct(), acct(), acct(), acct()];
  for (const x of [a, b, c, d, e]) l.ensure(x, "");
  const opts = { perClient: 2, dayCap: U(0.07) };
  assert.equal(l.trialStatus(a, U(0.02), "ip1", opts), null, "eligible");
  assert.equal(l.account(a).free, 0n, "read-only");
  assert.equal(l.trial(a, U(0.02), "ip1", opts), U(0.02));
  assert.equal(l.trialStatus(a, U(0.02), "ip1", opts), "given");
  assert.equal(l.trial(b, U(0.02), "ip1", opts), U(0.02));
  assert.equal(l.trialStatus(c, U(0.02), "ip1", opts), "network_limit");
  assert.equal(l.trial(c, U(0.02), "ip1", opts), 0n, "agrees with trial()");
  assert.equal(l.trial(d, U(0.02), "ip2", opts), U(0.02));
  assert.equal(l.trialStatus(e, U(0.02), "ip3", opts), "daily_pool_empty", "0.06 given + 0.02 > 0.07");
  assert.equal(l.trial(e, U(0.02), "ip3", opts), 0n);
  l.setMeta("ckpt:x", 12);
  assert.equal(l.delMeta("ckpt:x"), true);
  assert.equal(l.meta("ckpt:x"), null);
  assert.equal(l.delMeta("ckpt:x"), false);
});
