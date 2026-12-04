// Node hardening: receipts without command text, seccomp program, disk quota, scheduler concurrency, crash checkpoints,
// closeAccount, client checks, IPv6 /64 keys, MCP local_path rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openLedger } from "../server/ledger.js";
import { processRunner, bwrapRunner, rmBox, usage } from "../server/runner.js";
import { createApp, clientKey, cmdHash } from "../server/app.js";
import { program, encode, decode, validate, run, RET, NR, EPERM, ENOSYS, AUDIT_ARCH_X86_64, DENY } from "../server/seccomp.js";
import { nodeKey, verifyReceipt, signReceipt } from "../src/receipt.js";
import { cloud, toMicro } from "../src/index.js";
import { tools } from "../src/mcp.js";

const fresh = () => mkdtempSync(join(tmpdir(), "shiki-"));
async function start(extra = {}, runner = processRunner()) {
  const l = extra.ledger || openLedger(":memory:");
  const a = createApp({ ledger: l, runner, key: nodeKey(fresh()), idleSeconds: 30, rateLimit: 0, schedulerTick: 0, ...extra });
  await new Promise((r) => a.server.listen(0, "127.0.0.1", r));
  return { app: a, ledger: l, url: `http://127.0.0.1:${a.server.address().port}`, async stop() { await a.shutdown(); a.server.close(); } };
}
const funded = async (n, amount = "1") => { const c = cloud(n.url, { dir: fresh() }); await c.balance(); n.ledger.credit(c.account, toMicro(amount), "t"); return c; };

test("receipts carry sha256 of commands, never the command text; old v1 receipts still verify", async () => {
  const n = await start();
  try {
    const c = await funded(n);
    const s = await c.open({ budget: "0.1" });
    const secret = "echo SECRET-TOKEN-123 > /dev/null";
    await s.exec(secret);
    const r = await s.stop();
    assert.equal(r.v, 2);
    assert.equal(verifyReceipt(r).ok, true);
    const pub = await (await fetch(`${n.url}/v1/receipts/${r.session}`)).text();
    assert.ok(!pub.includes("SECRET-TOKEN"), "the public receipt must not contain the command");
    assert.deepEqual(JSON.parse(pub).execs[0], { sha256: cmdHash(secret), code: 0, signal: null });
    const k = nodeKey(fresh());
    const v1 = signReceipt({ v: 1, mode: "cloud", session: "0x1", execs: [{ cmd: "ls", code: 0, signal: null }] }, k);
    assert.equal(verifyReceipt(v1).ok, true);
  } finally { await n.stop(); }
});

test("a client cannot claim the scheduler's extra slot by sending source=sched", async () => {
  const n = await start({ maxPerAccount: 1 });
  try {
    const c = await funded(n);
    const s = await c.open({ budget: "0.1", source: "sched" });
    assert.equal(n.ledger.session(s.id).source, "api");
    await assert.rejects(c.open({ budget: "0.1", source: "sched" }), (e) => e.status === 429);
    await s.stop();
  } finally { await n.stop(); }
});

test("seccomp program: valid, small, and denies what it should", () => {
  const p = program();
  assert.ok(p.length < 4096);
  const bytes = encode(p);
  assert.equal(bytes.length, p.length * 8);
  const q = decode(bytes);
  assert.deepEqual(q, p);
  assert.ok(validate(q));
  const errno = (e) => RET.ERRNO | e;
  assert.equal(run(q, { nr: 0 }), RET.ALLOW, "read");
  assert.equal(run(q, { nr: 59 }), RET.ALLOW, "execve");
  for (const name of DENY) assert.equal(run(q, { nr: NR[name] }), errno(EPERM), name);
  assert.equal(run(q, { nr: NR.clone, args: [0x11] }), RET.ALLOW, "fork-style clone");
  assert.equal(run(q, { nr: NR.clone, args: [0x3d0f00] }), RET.ALLOW, "thread clone");
  assert.equal(run(q, { nr: NR.clone, args: [0x10000000 | 0x11] }), errno(EPERM), "clone NEWUSER");
  assert.equal(run(q, { nr: NR.clone, args: [0x40000000] }), errno(EPERM), "clone NEWNET");
  assert.equal(run(q, { nr: NR.clone3 }), errno(ENOSYS));
  assert.equal(run(q, { nr: NR.personality, args: [0] }), RET.ALLOW);
  assert.equal(run(q, { nr: NR.personality, args: [0xffffffff] }), RET.ALLOW);
  assert.equal(run(q, { nr: NR.personality, args: [0x0040000] }), errno(EPERM));
  assert.equal(run(q, { nr: NR.ioctl, args: [1, 0x5412] }), errno(EPERM), "TIOCSTI");
  assert.equal(run(q, { nr: NR.ioctl, args: [1, 0x5401] }), RET.ALLOW, "TCGETS");
  assert.equal(run(q, { nr: 0x40000000 }), errno(EPERM), "x32 read");
  assert.equal(run(q, { nr: 0, arch: 0x40000003 }), RET.KILL_PROCESS, "i386");
  assert.equal(run(q, { nr: 0, arch: AUDIT_ARCH_X86_64 }), RET.ALLOW);
});

// bwrap must be installed AND allowed to make a sandbox here (some CI runners block user namespaces);
// the production node runs the same check as a self-test on every deploy
const hasBwrap = process.platform === "linux" && process.arch === "x64" && spawnSync("bwrap", ["--version"]).status === 0
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "--die-with-parent", "true"]).status === 0;
test("bwrap sandbox: unshare -U is blocked by the seccomp filter", { skip: !hasBwrap && "needs bwrap on x86_64 Linux with user namespaces allowed" }, async () => {
  const r = bwrapRunner({ root: join(fresh(), "boxes"), workers: { shell: { label: "sh", path: [] } }, log: () => {},
    // this test is about seccomp; RLIMIT_NPROC counts every process of the uid, and CI runners already run more than 64
    nproc: 1 << 20 });
  assert.ok(r.seccomp);
  const box = await r.create("0x" + "c".repeat(64), "shell");
  const out = []; const x = r.exec(box, "unshare -U true && echo ESCAPED || echo blocked; echo hi > /tmp/t; cat /tmp/t", { onData: (k, b) => out.push(b) });
  await x.done;
  const text = Buffer.concat(out).toString();
  assert.match(text, /blocked/); assert.doesNotMatch(text, /ESCAPED/); assert.match(text, /hi/);
  assert.ok(existsSync(join(box.ref, "tmp", "t")), "/tmp lives in the box dir");
  await r.destroy(box);
});

test("a box that chmods its own dirs read-only is still removed; usage opens them back up", async () => {
  const d = fresh();
  mkdirSync(join(d, "a", "b"), { recursive: true });
  writeFileSync(join(d, "a", "b", "f"), Buffer.alloc(50_000));
  chmodSync(join(d, "a", "b"), 0o500); chmodSync(join(d, "a"), 0o000);
  assert.ok((await usage(d)) >= 50_000);
  rmBox(d);
  assert.equal(existsSync(d), false);
});

test("disk quota closes a session that writes too much", async () => {
  const n = await start({ diskMb: 1, diskPollMs: 200 });
  try {
    const c = await funded(n);
    const s = await c.open({ budget: "0.1" });
    const out = await s.exec("head -c 3000000 /dev/zero > big; sleep 20");
    assert.equal(out.closed, true);
    assert.equal((await s.stop()).status, "disk_limit");
  } finally { await n.stop(); }
});

test("new sessions are refused when the data disk is low", async () => {
  const n = await start({ minFreeGb: 1e9 });
  try {
    const c = await funded(n);
    await assert.rejects(c.open({ budget: "0.1" }), (e) => e.status === 503 && /disk/.test(e.message));
    assert.equal((await c.balance()).held, "0.000000");
  } finally { await n.stop(); }
});

test("scheduler: due schedules run side by side, and a run is capped by schedMaxSeconds", async () => {
  const n = await start({ schedConcurrency: 2, schedMaxSeconds: 2, maxPerAccount: 1 });
  try {
    const a = await funded(n), b = await funded(n);
    await a.schedule({ cmd: "sleep 30", every: 5, budget: "0.04", cap: "0.1" });
    await b.schedule({ cmd: "sleep 30", every: 5, budget: "0.04", cap: "0.1" });
    const t = Date.now();
    await n.app.tick();
    const took = Date.now() - t;
    assert.ok(took < 5000, `both runs should finish within ~2 s side by side, took ${took} ms`);
    for (const c of [a, b]) {
      const [sc] = (await c.schedules()).schedules;
      const r = await c.receipt(sc.last.split("/").pop());
      assert.equal(r.status, "time_limit"); assert.equal(r.seconds, 2);
      assert.equal(sc.today.spent, "0.000800");
    }
  } finally { await n.stop(); }
});

test("a crash charges the last checkpoint instead of nothing", async () => {
  const l = openLedger(join(fresh(), "ledger.db"));
  const n = await start({ ledger: l, checkpointMs: 0 });
  const c = await funded(n);
  const s = await c.open({ budget: "0.5" });
  await new Promise((r) => setTimeout(r, 2100));
  n.app.checkpoint();
  const ck = Number(l.meta("ckpt:" + s.id));
  assert.ok(ck >= 3);
  // the node dies without closing: a second node on the same ledger recovers
  const app2 = createApp({ ledger: l, runner: processRunner(), key: nodeKey(fresh()) });
  const rec = await app2.recover();
  assert.equal(rec.refunded, 1); assert.equal(rec.charged, 1);
  const row = l.session(s.id);
  assert.equal(row.status, "interrupted"); assert.equal(row.seconds, ck);
  assert.equal(BigInt(row.paid), BigInt(ck) * 400n);
  assert.ok(!l.meta("ckpt:" + s.id), "checkpoint cleared");
  await app2.shutdown(); n.app.live.clear(); await n.stop();
});

test("closeAccount closes every open session of that account and charges them", async () => {
  const n = await start({ maxPerAccount: 3 });
  try {
    const c = await funded(n), other = await funded(n);
    const s1 = await c.open({ budget: "0.1" }), s2 = await c.open({ budget: "0.1" }), o = await other.open({ budget: "0.1" });
    await n.app.closeAccount(c.account);
    for (const s of [s1, s2]) { const row = n.ledger.session(s.id); assert.equal(row.status, "account_closed"); assert.ok(BigInt(row.paid) > 0n); }
    assert.equal(n.ledger.session(o.id).status, "open");
    await o.stop();
  } finally { await n.stop(); }
});

test("the client refuses a receipt for another session or above the budget", async () => {
  const k = nodeKey(fresh());
  const { createServer } = await import("node:http");
  let receipt;
  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/sessions") return res.end(JSON.stringify({ session: "0x" + "1".repeat(64), opened: new Date().toISOString(), maxSeconds: 10, rate: "0.000400", budget: "0.004000", node: k.id }));
    if (req.url === "/v1/account") return res.end("{}");
    res.end(JSON.stringify({ receipt }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const c = cloud(`http://127.0.0.1:${srv.address().port}`, { dir: fresh() });
  try {
    receipt = signReceipt({ v: 2, session: "0x" + "2".repeat(64), paid: "0.001000 USDG" }, k);
    await assert.rejects((await c.open({ budget: "0.004" })).stop(), /different session/);
    receipt = signReceipt({ v: 2, session: "0x" + "1".repeat(64), paid: "0.005000 USDG" }, k);
    await assert.rejects((await c.open({ budget: "0.004" })).stop(), /more than the session budget/);
  } finally { srv.close(); }
});

test("IPv6 clients are counted by /64", () => {
  assert.equal(clientKey("2001:db8:1:2:aaaa::1"), clientKey("2001:db8:1:2:bbbb:cccc:dddd:eeee"));
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"));
  assert.equal(clientKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
});

test("MCP: local_path stays inside the working dir, never SHIKI_HOME or dotfiles; schedules are capped per day", async () => {
  const n = await start();
  try {
    const cwd = fresh(), home = fresh();
    writeFileSync(join(cwd, "ok.txt"), "fine"); writeFileSync(join(cwd, ".env"), "SECRET=1");
    const outside = join(fresh(), "x.txt"); writeFileSync(outside, "no");
    let linked = true; try { symlinkSync(outside, join(cwd, "link.txt")); } catch { linked = false; }
    const t = tools({ url: n.url, dir: home, cwd, maxBudget: "0.1" });
    const acct = cloud(n.url, { dir: home }); await acct.balance(); n.ledger.credit(acct.account, toMicro("1"));
    const runWith = (local_path) => t.call.shiki_run({ command: "cat f", files: [{ path: "f", local_path }] });
    const good = await runWith(join(cwd, "ok.txt"));
    assert.match(good.content[0].text, /fine/);
    assert.match((await runWith(outside)).content[0].text, /outside the directory/);
    assert.match((await runWith(join(cwd, ".env"))).content[0].text, /dotfile/);
    assert.match((await runWith(join(home, "node.key"))).content[0].text, /outside the directory|SHIKI_HOME/);
    if (linked) assert.match((await runWith(join(cwd, "link.txt"))).content[0].text, /outside the directory/);
    const big = await t.call.shiki_schedule({ command: "echo hi", daily_cap: "5" });
    assert.equal(big.isError, true); assert.match(big.content[0].text, /max-daily/);
    const ok = await t.call.shiki_schedule({ command: "echo hi" });
    assert.equal(ok.isError, false); assert.equal(ok.structuredContent.cap, "0.100000");
  } finally { await n.stop(); }
});
