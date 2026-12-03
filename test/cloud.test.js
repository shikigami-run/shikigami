import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../server/ledger.js";
import { processRunner, dockerRunner } from "../server/runner.js";
import { createApp } from "../server/app.js";
import { nodeKey, verifyReceipt } from "../src/receipt.js";
import { signRequest } from "../src/auth.js";
import { cloud, toMicro } from "../src/index.js";

const fresh = () => mkdtempSync(join(tmpdir(), "shiki-"));
let app, url, ledger;

async function start(runner, extra = {}) {
  const l = openLedger(":memory:");
  const a = createApp({ ledger: l, runner, key: nodeKey(fresh()), idleSeconds: 30, ...extra });
  await new Promise((r) => a.server.listen(0, "127.0.0.1", r));
  return { app: a, ledger: l, url: `http://127.0.0.1:${a.server.address().port}` };
}
before(async () => ({ app, url, ledger } = await start(processRunner())));
after(async () => { await app.shutdown(); app.server.close(); });

const funded = async (amount = "1") => {
  const c = cloud(url, { dir: fresh() });
  await c.balance(); // first signed request creates the account
  ledger.credit(c.account, toMicro(amount), "test");
  return c;
};

test("node info is public", async () => {
  const n = await (await fetch(url + "/v1/node")).json();
  assert.equal(n.rate, "0.000400");
  assert.match(n.node.id, /^0x[0-9a-f]{40}$/);
});

test("open, exec, stop: pays the seconds, refunds the rest, signs a receipt", async () => {
  const c = await funded("1");
  const s = await c.open({ worker: "shell", budget: "0.5" });
  assert.equal((await c.balance()).held, "0.500000");
  const out = await s.exec(["sh", "-c", "echo hi; echo oops >&2; exit 3"]);
  assert.equal(out.stdout, "hi\n"); assert.equal(out.stderr, "oops\n"); assert.equal(out.code, 3);
  const r = await s.stop();
  assert.equal(verifyReceipt(r).ok, true);
  assert.equal(r.mode, "cloud"); assert.equal(r.settlement, "ledger"); assert.equal(r.account, c.account);
  assert.equal(r.execs[0].code, 3);
  const paid = toMicro(r.paid.split(" ")[0]);
  assert.equal(paid, BigInt(r.seconds) * 400n);
  const a = await c.balance();
  assert.equal(a.held, "0.000000");
  assert.equal(toMicro(a.free), toMicro("1") - paid);
  const pub = await (await fetch(`${url}/v1/receipts/${r.session}`)).json();
  assert.equal(pub.sig, r.sig);
});

test("no balance, no session", async () => {
  const c = cloud(url, { dir: fresh() });
  await assert.rejects(c.open({ budget: "0.1" }), (e) => e.status === 402);
});

test("budget limits are enforced", async () => {
  const c = await funded("50");
  await assert.rejects(c.open({ budget: "11" }), /maximum/);
  await assert.rejects(c.open({ budget: "0.0001" }), /minimum/);
  await assert.rejects(c.open({ worker: "cobol", budget: "0.1" }), /unknown worker/);
});

test("someone else's key cannot touch your session", async () => {
  const a = await funded(), b = await funded();
  const s = await a.open({ budget: "0.1" });
  const bad = await fetch(`${url}/v1/sessions/${s.id}/exec`, { method: "POST", body: '{"cmd":"id"}',
    headers: { "content-type": "application/json", ...signRequest(nodeKey(fresh()), "POST", `/v1/sessions/${s.id}/exec`, '{"cmd":"id"}') } });
  assert.equal(bad.status, 404);
  await s.stop();
  void b;
});

test("unsigned, tampered and replayed requests are refused", async () => {
  assert.equal((await fetch(url + "/v1/account")).status, 401);
  const key = nodeKey(fresh());
  const h = signRequest(key, "GET", "/v1/account");
  assert.equal((await fetch(url + "/v1/account", { headers: h })).status, 200);
  assert.equal((await fetch(url + "/v1/account", { headers: h })).status, 401, "replay");
  const h2 = signRequest(key, "POST", "/v1/sessions", '{"budget":"0.1"}');
  const r = await fetch(url + "/v1/sessions", { method: "POST", headers: { ...h2, "content-type": "application/json" }, body: '{"budget":"9"}' });
  assert.equal(r.status, 401, "body swapped after signing");
  const old = { ...signRequest(key, "GET", "/v1/account"), "x-shiki-ts": String(Date.now() - 120_000) };
  assert.equal((await fetch(url + "/v1/account", { headers: old })).status, 401, "stale");
});

test("the budget stops a long command and the sandbox", async () => {
  const c = await funded();
  const s = await c.open({ budget: "0.0008" }); // 2 seconds
  const t = Date.now();
  const out = await s.exec("sleep 30");
  assert.ok(Date.now() - t < 6000);
  assert.equal(out.closed, true);
  const r = await s.stop();
  assert.equal(r.status, "budget_exhausted");
  assert.equal(r.seconds, 2);
  assert.equal(r.refund, "0.000000 USDG");
});

test("a private node only opens sessions for allowed accounts", async () => {
  let okAccount = null;
  const p = await start(processRunner(), { allowed: (a) => a === okAccount });
  try {
    const yes = cloud(p.url, { dir: fresh() }), no = cloud(p.url, { dir: fresh() });
    okAccount = yes.account;
    for (const c of [yes, no]) { await c.balance(); p.ledger.credit(c.account, toMicro("1")); }
    const n = await (await fetch(p.url + "/v1/node")).json();
    assert.equal(n.access, "private");
    await assert.rejects(no.open({ budget: "0.1" }), (e) => e.status === 403 && /private/.test(e.message));
    const s = await yes.open({ budget: "0.1" });
    assert.equal((await s.exec("echo ok")).stdout, "ok\n");
    await s.stop();
  } finally { await p.app.shutdown(); p.app.server.close(); }
});

test("crash recovery refunds open sessions", async () => {
  const l = openLedger(":memory:");
  const k = nodeKey(fresh());
  l.ensure("0x" + "a".repeat(40), "x"); l.credit("0x" + "a".repeat(40), toMicro("1"));
  l.openSession({ id: "0x" + "b".repeat(64), account: "0x" + "a".repeat(40), worker: "shell", rate: 400n, budget: toMicro("0.5"), opened: Date.now() - 5000 });
  const a = createApp({ ledger: l, runner: processRunner(), key: k });
  const rec = await a.recover();
  assert.equal(rec.refunded, 1);
  assert.equal(l.account("0x" + "a".repeat(40)).free, toMicro("1"));
  assert.equal(JSON.parse(l.session("0x" + "b".repeat(64)).receipt).status, "interrupted");
});

test("docker sandbox is locked down", { skip: !process.env.SHIKI_TEST_DOCKER && "set SHIKI_TEST_DOCKER=1 to run" }, async () => {
  const d = await start(dockerRunner());
  try {
    const c = cloud(d.url, { dir: fresh() });
    await c.balance(); d.ledger.credit(c.account, toMicro("1"));
    const s = await c.open({ worker: "python", budget: "0.2" });
    const py = await s.exec(["python", "-c", "print(6*7)"]);
    assert.equal(py.stdout.trim(), "42");
    const who = await s.exec("id -u; touch /etc/x 2>&1 || echo ro; wget -q -T 2 -O- http://1.1.1.1 2>&1 || echo nonet; cat /proc/1/cmdline | tr '\\0' ' '");
    assert.match(who.stdout, /^1000\n/);
    assert.match(who.stdout, /ro/);
    assert.match(who.stdout, /nonet/);
    const r = await s.stop();
    assert.equal(r.image, "python:3.12-slim");
    assert.equal(verifyReceipt(r).ok, true);
  } finally { await d.app.shutdown(); d.app.server.close(); }
});

test("a command longer than the idle timeout keeps running", async () => {
  const d = await start(processRunner(), { idleSeconds: 1 });
  try {
    const c = cloud(d.url, { dir: fresh() }); await c.balance(); d.ledger.credit(c.account, toMicro("1"));
    const s = await c.open({ worker: "shell", budget: "0.1" });
    const r = await s.exec("sleep 2.5; echo done");
    assert.equal(r.stdout.trim(), "done");
    assert.equal((await s.stop()).status, "completed");
  } finally { await d.app.shutdown(); d.app.server.close(); }
});

test("a reader that stops reading pauses the command instead of filling the node's memory", async () => {
  const d = await start(processRunner());
  try {
    const dir = fresh(), c = cloud(d.url, { dir }); await c.balance(); d.ledger.credit(c.account, toMicro("1"));
    const s = await c.open({ worker: "shell", budget: "0.1" });
    const path = `/v1/sessions/${s.id}/exec`, body = JSON.stringify({ cmd: "head -c 200000000 /dev/zero" });
    const { request } = await import("node:http");
    const before = process.memoryUsage().rss;
    const res = await new Promise((ok) => {
      const u = new URL(d.url + path);
      const req = request({ host: u.hostname, port: u.port, path, method: "POST", headers: { "content-type": "application/json", ...signRequest(nodeKey(dir), "POST", path, body) } }, (r) => { r.pause(); ok(r); });
      req.end(body);
    });
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(process.memoryUsage().rss - before < 80e6, "node memory grew while the reader was paused");
    res.destroy();
    await s.stop();
  } finally { await d.app.shutdown(); d.app.server.close(); }
});

test("a worker name that is not a real worker is refused before any funds are held", async () => {
  const c = await funded("1");
  for (const worker of ["__proto__", "constructor", "toString"]) await assert.rejects(c.open({ worker, budget: "0.1" }), /unknown worker/);
  assert.equal((await c.balance()).free, "1.000000");
});

test("a request body that never arrives is dropped", async () => {
  const { createConnection } = await import("node:net");
  const port = new URL(url).port, t0 = Date.now();
  const closed = await new Promise((resolve) => {
    const s = createConnection(port, "127.0.0.1", () => s.write("POST /v1/sessions HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n"));
    s.on("data", () => {}); s.on("close", () => resolve(Date.now() - t0)); setTimeout(() => { s.destroy(); resolve(-1); }, 25_000);
  });
  assert.ok(closed > 0 && closed < 20_000, `connection should be dropped, got ${closed}`);
});

test("one address cannot flood the node", async () => {
  const { app: a2, url: u2 } = await start(processRunner(), { rateLimit: 5 });
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await fetch(u2 + "/v1/node")).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
  // behind the proxy, each real client gets its own allowance
  assert.equal((await fetch(u2 + "/v1/node", { headers: { "x-forwarded-for": "203.0.113.9" } })).status, 200);
  await a2.shutdown(); a2.server.close();
});
