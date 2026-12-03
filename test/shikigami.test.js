// SHIKIGAMI additions on top of the node: vault money vs free credit, refunds, daily cap, scheduler, holder credit, links.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../server/ledger.js";
import { processRunner } from "../server/runner.js";
import { createApp } from "../server/app.js";
import { nodeKey, verifyReceipt } from "../src/receipt.js";
import { cloud, toMicro } from "../src/index.js";

const fresh = () => mkdtempSync(join(tmpdir(), "shiki-"));
const KEY = "k".repeat(40);
let app, url, ledger;
before(async () => {
  ledger = openLedger(":memory:");
  app = createApp({ ledger, runner: processRunner(), key: nodeKey(fresh()), idleSeconds: 30, schedulerTick: 0, dailyCap: "1", internalKey: KEY, rateLimit: 0 });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => { await app.shutdown(); app.server.close(); });

let n = 0;
const vaultDeposit = (account, usdg) => ledger.deposit({ id: `tx${++n}:0`, account, sender: "0x" + "1".repeat(40), amount: toMicro(usdg), tx: "0x" + String(n).padStart(64, "0"), block: n });
const user = async () => { const c = cloud(url, { dir: fresh() }); await c.balance(); return c; };

test("free credit is spent first; only vault money becomes unsettled", async () => {
  const c = await user();
  ledger.credit(c.account, toMicro("0.002"), "free test");     // 5 s free
  vaultDeposit(c.account, "1");
  const s = await c.open({ budget: "0.01" });
  await s.exec("sleep 7"); const r = await s.stop();
  assert.ok(verifyReceipt(r).ok);
  const a = ledger.account(c.account), paid = toMicro(r.paid.split(" ")[0]);
  assert.equal(a.free, 0n);
  assert.equal(a.unsettled, paid - toMicro("0.002"));
  assert.equal(a.balance, toMicro("1") - a.unsettled);
  assert.equal(a.held, 0n);
  // settler marks it settled
  ledger.settled(c.account, a.unsettled, "0xabc");
  assert.equal(ledger.account(c.account).unsettled, 0n);
  assert.equal(ledger.settlements(5)[0].tx, "0xabc");
});

test("a refund request freezes the account; the refund comes out of the balance", async () => {
  const c = await user();
  vaultDeposit(c.account, "0.5");
  assert.ok(ledger.refundRequested({ id: "rr1:0", account: c.account, tx: "0xrr" }));
  await assert.rejects(c.open({ budget: "0.004" }), /refund is pending/);
  assert.equal((await c.balance()).refundPending, true);
  assert.ok(ledger.refunded({ id: "rf1:0", account: c.account, amount: toMicro("0.5"), tx: "0xrf" }));
  assert.ok(!ledger.refunded({ id: "rf1:0", account: c.account, amount: toMicro("0.5"), tx: "0xrf" }), "same event twice is ignored");
  const a = ledger.account(c.account);
  assert.equal(a.balance, 0n); assert.equal(a.frozen, false);
});

test("vault spending per account per day stops at the on-chain cap", async () => {
  const c = await user();
  vaultDeposit(c.account, "5");
  const s = await c.open({ budget: "0.9" });                 // held (counts until it closes)
  await assert.rejects(c.open({ budget: "0.9" }), /daily vault spending cap/);
  await s.stop();
  const s2 = await c.open({ budget: "0.9" }); await s2.stop(); // after closing only what was paid counts
});

test("scheduler: runs on its own, receipts each run, stops at the daily cap, owner-only controls", async () => {
  const c = await user(), other = await user();
  vaultDeposit(c.account, "1");
  const x = await c.schedule({ cmd: "echo tick", name: "price-watch", every: 1, budget: "0.004", cap: "0.0046" });
  assert.equal(x.state, "running");
  await app.tick();                                         // run 1
  let [sc] = (await c.schedules()).schedules;
  assert.equal(sc.today.runs, 1);
  assert.ok(sc.last);
  const rec = await c.receipt(sc.last.split("/").pop());
  assert.ok(verifyReceipt(rec).ok);
  assert.equal(ledger.session(rec.session).source, "sched");
  for (let i = 0; i < 5 && !/daily cost cap/.test(sc.why || ""); i++) {
    ledger.setScheduleState(sc.id, "running", null, Date.now());  // pretend the minute passed
    await app.tick();
    [sc] = (await c.schedules()).schedules;
  }
  assert.match(sc.why, /daily cost cap/);
  assert.ok(toMicro(sc.today.spent) + toMicro(sc.budget) > toMicro(sc.cap));
  assert.ok(toMicro(sc.today.spent) <= toMicro(sc.cap), "never spends past the cap");
  assert.ok(Date.parse(sc.next) > Date.now() + 60_000, "resumes at midnight");
  await assert.rejects(other.scheduleAction(sc.id, "pause"), /no such schedule/);
  assert.equal((await c.scheduleAction(sc.id, "pause")).state, "paused");
  assert.equal((await c.scheduleAction(sc.id, "delete")).deleted, true);
  assert.equal((await c.schedules()).schedules.length, 0);
});

test("schedule input is validated", async () => {
  const c = await user();
  await assert.rejects(c.schedule({ cmd: "", every: 5 }), /cmd/);
  await assert.rejects(c.schedule({ cmd: "x", every: 0 }), /every/);
  await assert.rejects(c.schedule({ cmd: "x", every: 5, cap: "50" }), /daily cap/);
  await assert.rejects(c.schedule({ cmd: "x", every: 5, until: "2001-01-01T00:00:00Z" }), /until/);
});

test("an empty vault stops a schedule with a reason", async () => {
  const c = await user();
  const x = await c.schedule({ cmd: "echo hi", every: 5, budget: "0.004", cap: "0.1" });
  ledger.setMeta("x", 1);
  // the account got a trial? no trial configured, so balance is 0
  await app.tick();
  const [sc] = (await c.schedules()).schedules;
  assert.equal(sc.id, x.id); assert.equal(sc.state, "stopped"); assert.match(sc.why, /balance empty/);
});

test("internal routes: link a wallet, holder credit once a day, refused without the key or via proxy", async () => {
  const c = await user(), w = "0x" + "9".repeat(40);
  const post = (p, body, h = {}) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json", "x-shiki-internal": KEY, ...h }, body: JSON.stringify(body) });
  assert.equal((await post("/v1/internal/link", { wallet: w, account: c.account }, { "x-shiki-internal": "nope".repeat(10) })).status, 404);
  assert.equal((await post("/v1/internal/link", { wallet: w, account: c.account }, { "x-forwarded-for": "1.2.3.4" })).status, 404);
  assert.equal((await post("/v1/internal/link", { wallet: w, account: c.account })).status, 200);
  assert.equal((await c.balance()).wallet, w);
  const h1 = await (await post("/v1/internal/holder", { account: c.account, amount: "0.12", note: "silver" })).json();
  assert.equal(h1.credited, "0.120000");
  const h2 = await (await post("/v1/internal/holder", { account: c.account, amount: "0.12", note: "silver" })).json();
  assert.equal(h2.credited, "0.000000", "once per UTC day");
  assert.equal((await c.balance()).free, "0.120000");
});

test("public stats show today, schedules, holders and settled totals", async () => {
  const st = await (await fetch(url + "/v1/stats")).json();
  for (const k of ["today", "schedules", "holders", "settled", "rate"]) assert.ok(k in st, k);
  assert.ok(st.recent.some((r) => r.source === "sched"));
});
