// Shikigami API.
//   GET  /v1/node                    who this node is, its rate and workers (public)
//   GET  /v1/account                 your balance and recent sessions (signed)
//   POST /v1/sessions                open a sandbox; the budget is held from your balance (signed)
//   POST /v1/sessions/:id/exec       run a command in it, output streamed as NDJSON (signed, owner)
//   POST /v1/sessions/:id/stop       close it: pay the seconds used, refund the rest, get the receipt (signed, owner)
//   GET  /v1/sessions/:id            status, and the receipt once closed (signed, owner)
//   GET  /v1/receipts/:id            a closed session's signed receipt (public: receipts are made to be checked;
//                                    since v2 they carry sha256 of each command, never the command text)
//   GET  /v1/schedules               your scheduled agents (signed)
//   POST /v1/schedules               create one: cmd, worker, every (minutes) or until (ISO time), budget per run, daily cap (signed)
//   POST /v1/schedules/:id/(pause|resume|delete)  (signed, owner)
//   GET  /v1/settlements             recent on-chain settlements (public)
// Billing is wall-clock: a session pays for every second it is open (start-up included), whatever it does with its CPU share.
import { createServer } from "node:http";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { signReceipt } from "../src/receipt.js";
import { toMicro, fromMicro, billedSeconds } from "../src/index.js";
import { makeVerifier } from "../src/auth.js";

const MAX_BODY = 64 * 1024;
const BODY_TIMEOUT_MS = 15_000; // a request body that has not arrived by then is dropped, so slow senders cannot hold connections open
const RECEIPT_V = 2;            // v2: execs carry sha256 of the command instead of its text (v1 receipts still verify)
const SOURCES = new Set(["api", "cli", "mcp", "web"]); // what a client may call itself; "sched" is set by the node only
const env = process.env;
const num = (v, d) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
export const cmdHash = (cmd) => "sha256:" + createHash("sha256").update(String(cmd)).digest("hex");

/** The key a client address is counted under: IPv4 as is, IPv6 by its /64 (one subscriber usually owns a whole /64). */
export function clientKey(ip) {
  let a = String(ip || "").trim().toLowerCase();
  if (a.startsWith("::ffff:") && a.includes(".")) return a.slice(7);
  if (!a.includes(":")) return a;
  a = a.split("%")[0];
  const [head, tail = ""] = a.split("::");
  const h = head ? head.split(":") : [], t = a.includes("::") && tail ? tail.split(":") : [];
  if (t.length && t[t.length - 1].includes(".")) t.splice(-1, 1, "0", "0"); // embedded IPv4 tail: only the first 64 bits matter
  const full = a.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(":") + "::/64";
}

export function createApp({ ledger, runner, key, trial = null, rate = "0.0004", maxSessions = 20, maxPerAccount = 3, idleSeconds = 300,
  maxBudget = "10", minBudget = "0.0004", currency = "USDG", deposit = null, allowed = null, rateLimit = 240, internalKey = "", dailyCap = "5", maxSchedules = 10, minEvery = 1, schedulerTick = 10_000,
  schedMaxSeconds = num(env.SHIKI_SCHED_MAX_SECONDS, 600), schedConcurrency = num(env.SHIKI_SCHED_CONCURRENCY, 2),
  diskMb = num(env.SHIKI_SESSION_DISK_MB, 200), diskPollMs = 1000,
  minFreeGb = num(env.SHIKI_MIN_FREE_GB, runner?.kind === "bwrap" ? 5 : 0), checkpointMs = 15_000, log = () => {} }) {
  // rateLimit: requests per minute per client address (0 turns it off)
  // allowed: null = public node; otherwise a function(account) -> bool, and only those accounts may open sessions
  // diskMb: most a session may keep in /work + /tmp (polled; over it the session is closed as disk_limit). 0 = off
  // minFreeGb: new sessions are refused while the data disk has less free space than this
  // schedMaxSeconds: longest one scheduled run may last, whatever its budget; schedConcurrency: scheduled runs at once
  // checkpointMs: how often the seconds used by open sessions are saved, so a crash charges them instead of nothing
  const rateM = toMicro(rate), maxBudgetM = toMicro(maxBudget), minBudgetM = toMicro(minBudget), dailyCapM = toMicro(dailyCap);
  const diskBytes = diskMb > 0 ? diskMb * 1024 * 1024 : 0;
  const check = makeVerifier();
  const live = new Map(); // session id -> { row, box, execs, hash, running, timers, maxSeconds }
  const ckptKey = (id) => "ckpt:" + id;
  const clearCkpt = (id) => { try { typeof ledger.delMeta === "function" ? ledger.delMeta(ckptKey(id)) : ledger.setMeta(ckptKey(id), ""); } catch {} };
  const safely = (p, what) => Promise.resolve(p).catch((e) => log(`${what}: ${e.message}`));

  async function close(id, status) {
    const s = live.get(id);
    if (!s || s.closing) return s?.closing;
    s.closing = (async () => {
      try {
        clearTimeout(s.expiry); clearTimeout(s.idle); clearInterval(s.disk);
        try { s.running?.kill(); } catch {}
        if (s.running) await s.running.done.catch(() => {});
        const closed = Date.now();
        // a sandbox that never started costs nothing
        const seconds = s.box ? Math.min(billedSeconds(closed - s.row.opened), s.maxSeconds) : 0;
        const budget = BigInt(s.row.budget), paid = BigInt(seconds) * rateM > budget ? budget : BigInt(seconds) * rateM;
        const receipt = signReceipt({
          v: RECEIPT_V, mode: "cloud", session: id, account: s.row.account, worker: s.row.worker, image: s.box?.image ?? null,
          opened: new Date(s.row.opened).toISOString(), closed: new Date(closed).toISOString(), seconds,
          rate: fromMicro(rateM, 6) + ` ${currency}/s`, budget: fromMicro(budget, 6) + ` ${currency}`,
          paid: fromMicro(paid, 6) + ` ${currency}`, refund: fromMicro(budget - paid, 6) + ` ${currency}`,
          status, settlement: "ledger", execs: s.execs, output: "sha256:" + s.hash.digest("hex"),
        }, key);
        ledger.closeSession(id, { closed, seconds, paid, status, receipt: JSON.stringify(receipt) });
        if (s.ckpt) clearCkpt(id);
        if (s.box) { try { await runner.destroy(s.box); } catch (e) { log(`destroy ${id.slice(0, 10)}: ${e.message}`); } }
        log(`close ${id.slice(0, 10)} ${status} ${seconds}s paid ${fromMicro(paid, 6)}`);
        return receipt;
      } finally { live.delete(id); }
    })();
    return s.closing;
  }
  // timers close sessions on their own; nothing may escape from them as an unhandled rejection
  const closeLater = (id, status) => safely(close(id, status), `close ${id.slice(0, 10)} (${status})`);
  // idle means no command running and none sent for idleSeconds; a long command keeps its session open until the budget ends
  const touch = (s) => { clearTimeout(s.idle); s.idle = setTimeout(() => (s.running ? touch(s) : closeLater(s.row.id, "idle_timeout")), idleSeconds * 1000); s.idle.unref?.(); };

  // every few seconds the seconds used by each open session are saved; after a crash they are charged, not given away
  const checkpoint = () => {
    for (const [id, s] of live) {
      if (s.closing || !s.box) continue;
      try { ledger.setMeta(ckptKey(id), Math.min(billedSeconds(Date.now() - s.row.opened), s.maxSeconds)); s.ckpt = true; }
      catch (e) { log("checkpoint: " + e.message); }
    }
  };
  const ckptTimer = checkpointMs ? setInterval(checkpoint, checkpointMs) : null; ckptTimer?.unref?.();

  // Sessions left open by a crash: charged the seconds of their last checkpoint (0 if they had none), the rest refunded.
  async function recover() {
    let swept = 0;
    try { swept = await runner.sweep(); } catch (e) { log("sweep: " + e.message); }
    let n = 0, charged = 0;
    for (const row of ledger.openSessions()) {
      if (live.has(row.id)) continue;
      const rateR = BigInt(row.rate), budget = BigInt(row.budget);
      const cap = rateR > 0n ? Number(budget / rateR) : 0;
      const seconds = Math.max(0, Math.min(Math.floor(Number(ledger.meta(ckptKey(row.id)) || 0)) || 0, cap));
      const paid = BigInt(seconds) * rateR > budget ? budget : BigInt(seconds) * rateR;
      const receipt = signReceipt({ v: RECEIPT_V, mode: "cloud", session: row.id, account: row.account, worker: row.worker, image: null,
        opened: new Date(row.opened).toISOString(), closed: new Date().toISOString(), seconds,
        rate: fromMicro(rateR, 6) + ` ${currency}/s`, budget: fromMicro(budget, 6) + ` ${currency}`,
        paid: fromMicro(paid, 6) + ` ${currency}`, refund: fromMicro(budget - paid, 6) + ` ${currency}`, status: "interrupted", settlement: "ledger",
        execs: [], output: null }, key);
      ledger.closeSession(row.id, { closed: Date.now(), seconds, paid, status: "interrupted", receipt: JSON.stringify(receipt) });
      clearCkpt(row.id);
      n++; if (paid > 0n) charged++;
    }
    return { swept, refunded: n, charged };
  }

  // free trial: a new account's first visit credits a small budget once, so anyone can run a real cloud session before funding
  // the salt that hides client addresses is kept in the ledger, so the per-address limit survives a restart
  const salt = ledger.meta("trial_salt") ?? (() => { const v = randomBytes(16).toString("hex"); ledger.setMeta("trial_salt", v); return v; })();
  // returns { got, reason }: reason says why an eligible new account got nothing (network_limit / daily_pool_empty)
  const grant = (acct, req) => {
    if (!trial || acct.balance > 0n || acct.free > 0n || acct.held > 0n) return { got: 0n, reason: null };
    const client = createHash("sha256").update(salt + clientKey(clientOf(req))).digest("hex").slice(0, 16);
    const got = ledger.trial(acct.id, trial.amount, client, trial);
    if (got) { log(`trial ${fromMicro(got, 6)} to ${acct.id.slice(0, 10)}`); return { got, reason: null }; }
    // needs ledger.trialStatus(id, amount, client, opts) -> "given" | "network_limit" | "daily_pool_empty" | null
    let reason = null;
    try { if (typeof ledger.trialStatus === "function") reason = ledger.trialStatus(acct.id, trial.amount, client, trial) || null; } catch {}
    return { got: 0n, reason: reason === "given" ? null : reason };
  };

  // Opens a sandbox session for an account: checks, holds the budget (free credit first), starts the box and its timers.
  async function openFor({ account, worker, budget, source, maxSeconds: cap = 0 }) {
    if (budget < minBudgetM) throw http(400, `budget is below the minimum of ${fromMicro(minBudgetM, 6)} ${currency}`);
    if (budget > maxBudgetM) throw http(400, `budget is above the maximum of ${fromMicro(maxBudgetM, 6)} ${currency} per session`);
    if (!Object.hasOwn(runner.images, worker)) throw http(400, `unknown worker "${worker}" (have: ${Object.keys(runner.images).join(", ")})`);
    if (live.size >= maxSessions) throw http(503, "this node is full, try again shortly");
    // scheduled runs get one slot of their own, so a schedule never fails because you are running something by hand
    if (ledger.countOpen(account) >= maxPerAccount + (source === "sched" ? 1 : 0)) throw http(429, maxPerAccount === 1 ? "you already have a session open; close it first (one per account)" : `at most ${maxPerAccount} open sessions per account`);
    if (minFreeGb > 0 && typeof runner.freeBytes === "function") {
      const free = await runner.freeBytes().catch(() => Infinity);
      if (free < minFreeGb * 1024 ** 3) { log(`refusing a session: ${Math.round(free / 1048576)} MB free on the data disk`); throw http(503, "this node is low on disk space, try again later"); }
    }
    const id = "0x" + randomBytes(32).toString("hex");
    const byBudget = Number(budget / rateM), maxSeconds = cap > 0 ? Math.min(byBudget, cap) : byBudget;
    const row = ledger.openSession({ id, account, worker, rate: rateM, budget, opened: Date.now(), source, dailyCap: dailyCapM });
    const s = { row, box: null, execs: [], hash: createHash("sha256"), running: null, maxSeconds };
    live.set(id, s);
    try { s.box = await runner.create(id, worker); }
    catch (e) { await close(id, "failed").catch(() => {}); throw http(e.status ?? 500, "could not start the sandbox: " + e.message); }
    // the clock started when the funds were held; the sandbox start-up is billed like any other second
    s.expiry = setTimeout(() => closeLater(id, maxSeconds < byBudget ? "time_limit" : "budget_exhausted"), Math.max(0, row.opened + maxSeconds * 1000 - Date.now())); s.expiry.unref?.();
    // disk quota: /work and /tmp both live in the box dir; bwrap 0.4 has no size limits, so the node polls and closes
    if (diskBytes && typeof runner.diskUsage === "function") {
      s.disk = setInterval(async () => {
        if (s.diskBusy || s.closing) return;
        s.diskBusy = true;
        try { const used = await runner.diskUsage(s.box); if (used > diskBytes) { log(`disk limit ${id.slice(0, 10)}: ${used} bytes`); closeLater(id, "disk_limit"); } }
        catch (e) { log("disk usage: " + e.message); }
        finally { s.diskBusy = false; }
      }, diskPollMs);
      s.disk.unref?.();
    }
    touch(s);
    log(`open ${id.slice(0, 10)} ${worker} ${source} budget ${fromMicro(budget, 6)} acct ${account.slice(0, 10)}`);
    return { s };
  }

  /** Closes every open session of an account (e.g. its refund was requested), charging the seconds used like a normal close. */
  async function closeAccount(account) {
    const ids = [...live].filter(([, s]) => s.row.account === account).map(([id]) => id);
    await Promise.all(ids.map((id) => close(id, "account_closed").catch((e) => log(`closeAccount ${id.slice(0, 10)}: ${e.message}`))));
  }

  // ---------- scheduler: agents that run on their own, each run a normal metered session with its own receipt ----------
  const nextMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
  const inFlight = new Map(); // schedule id -> its running promise
  async function runSchedule(sc) {
    const now = Date.now(), day = new Date().toISOString().slice(0, 10);
    if (sc.until_at && now >= sc.until_at) { ledger.setScheduleState(sc.id, "done", "watch window ended", now); return; }
    const spent = sc.day === day ? BigInt(sc.spent_day) : 0n, budget = BigInt(sc.budget);
    if (spent + budget > BigInt(sc.cap)) { ledger.setScheduleState(sc.id, "running", "daily cost cap reached, resumes 00:00 UTC", nextMidnight()); return; }
    const next = Math.max(now + 5_000, sc.next_at + sc.every_min * 60_000);
    let s;
    try { ({ s } = await openFor({ account: sc.account, worker: sc.worker, budget, source: "sched", maxSeconds: schedMaxSeconds })); }
    catch (e) {
      if (e.status === 402 || e.status === 423 || e.status === 404) ledger.setScheduleState(sc.id, "stopped", e.status === 423 ? "refund pending" : e.message.startsWith("daily") ? "daily vault cap reached" : "vault balance empty", now);
      else ledger.setScheduleState(sc.id, "running", "node busy, retrying", now + 60_000);
      log(`schedule ${sc.id.slice(0, 10)} skipped: ${e.message}`); return;
    }
    const id = s.row.id;
    try {
      s.running = runner.exec(s.box, sc.cmd, { onData: (k, b) => s.hash.update(b) });
      const r = await s.running.done; s.running = null; s.execs.push({ sha256: cmdHash(sc.cmd), code: r.code, signal: r.signal });
    } catch (e) { s.running = null; log("schedule exec: " + e.message); }
    // the run may already have been closed by its time or budget limit: then its receipt is in the ledger
    const receipt = (await close(id, "completed").catch((e) => { log("schedule close: " + e.message); })) ?? JSON.parse(ledger.session(id)?.receipt || "null");
    const paid = toMicro(String(receipt?.paid || "0").split(" ")[0]);
    const { spent: sp } = ledger.scheduleRan(sc, { session: id, paid, nextAt: next });
    if (sp + budget > BigInt(sc.cap)) ledger.setScheduleState(sc.id, "running", "daily cost cap reached, resumes 00:00 UTC", nextMidnight());
    else if (sc.why) ledger.setScheduleState(sc.id, "running", null, next);
  }
  // Starts due schedules side by side (up to schedConcurrency at once, always leaving one slot for people), without
  // waiting for runs started by an earlier tick: a long run no longer holds up every other schedule.
  // Resolves when the runs this tick started have finished (tests await it).
  function tick() {
    const started = [];
    const room = Math.max(0, schedConcurrency - inFlight.size);
    if (room) {
      let due = [];
      try { due = ledger.dueSchedules(room + inFlight.size + 4); } catch (e) { log("schedule: " + e.message); }
      for (const sc of due) {
        if (started.length >= room || live.size >= maxSessions - 1) break;
        if (inFlight.has(sc.id)) continue;
        const p = runSchedule(sc).catch((e) => log("schedule: " + e.message)).finally(() => inFlight.delete(sc.id));
        inFlight.set(sc.id, p); started.push(p);
      }
    }
    return Promise.all(started).then(() => {});
  }
  const schedTimer = schedulerTick ? setInterval(tick, schedulerTick) : null; schedTimer?.unref?.();

  const schedView = (sc) => ({ id: sc.id, name: sc.name, worker: sc.worker, cmd: sc.cmd, every: sc.every_min, until: sc.until_at ? new Date(sc.until_at).toISOString() : null,
    budget: fromMicro(BigInt(sc.budget), 6), cap: fromMicro(BigInt(sc.cap), 6), state: sc.state, why: sc.why,
    today: { runs: sc.day === new Date().toISOString().slice(0, 10) ? sc.runs_day : 0, spent: fromMicro(sc.day === new Date().toISOString().slice(0, 10) ? BigInt(sc.spent_day) : 0n, 6) },
    runs: sc.runs, next: sc.state === "running" ? new Date(sc.next_at).toISOString() : null, last: sc.last_session ? `/v1/receipts/${sc.last_session}` : null });
  const mySchedule = (id, who) => { const sc = ledger.schedule(id); if (!sc || sc.account !== who.account || sc.state === "deleted") throw http(404, "no such schedule"); return sc; };
  const internal = (req) => {
    const ra = req.socket.remoteAddress || "", loop = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
    const given = String(req.headers["x-shiki-internal"] || "");
    if (!internalKey || internalKey.length < 32 || !loop || req.headers["x-forwarded-for"] || given.length !== internalKey.length
      || !timingSafeEqual(Buffer.from(given), Buffer.from(internalKey))) throw http(404, "not found");
  };

  const routes = [
    ["GET", /^\/v1\/node$/, false, async () => ({ node: { id: key.id, pub: key.pub }, rate: fromMicro(rateM, 6), currency, deposit,
      unit: "second", workers: Object.keys(runner.images), runner: runner.kind, sandbox: runner.runtime === "runsc" ? "gvisor" : (runner.runtime || runner.kind), minBudget: fromMicro(minBudgetM, 6), maxBudget: fromMicro(maxBudgetM, 6),
      idleSeconds, settlement: "ledger", access: allowed ? "private" : "public", receipts: { v: RECEIPT_V, commands: "sha256" },
      limits: { diskMb: diskBytes ? diskMb : null, schedMaxSeconds, seccomp: runner.kind === "docker" ? "docker-default" : runner.seccomp ? "on" : "off", cgroups: runner.kind === "docker" ? "docker" : runner.cgroups || null },
      trial: trial ? { amount: fromMicro(trial.amount, 6), note: "credited once to a new account on its first request" } : null })],

    ["GET", /^\/v1\/stats$/, false, async () => {
      const st = ledger.stats();
      return { node: key.id, currency, sessions: st.sessions, seconds: st.seconds, paid: fromMicro(st.paid, 6), accounts: st.accounts,
        deposits: st.deposits, deposited: fromMicro(st.deposited, 6), settled: fromMicro(st.settled, 6), today: st.today, schedules: st.schedules, holders: st.holders, rate: fromMicro(rateM, 6),
        recent: st.recent.map((r) => ({ session: r.id, worker: r.worker, source: r.source, seconds: r.seconds, paid: fromMicro(BigInt(r.paid ?? 0), 6), free: BigInt(r.paid_vault ?? 0) === 0n, closed: new Date(r.closed).toISOString(), receipt: `/v1/receipts/${r.id}` })) };
    }],

    // public: deposits credited to an account (the fund page polls this; deposits are public on chain anyway)
    ["GET", /^\/v1\/accounts\/(0x[0-9a-f]{40})\/deposits$/, false, async ({ m }) => ({ account: m[1],
      deposits: ledger.deposits(m[1], 20).map((d) => ({ amount: fromMicro(BigInt(d.amount), 6), tx: String(d.tx).toLowerCase(), block: d.block, at: new Date(d.at).toISOString() })) })],

    ["GET", /^\/v1\/account$/, true, async ({ who, req }) => {
      let a = ledger.ensure(who.account, who.pub);
      const { got: trialed, reason: trialReason } = grant(a, req); if (trialed) a = ledger.account(a.id);
      return { account: a.id, currency, balance: fromMicro(a.balance, 6), free: fromMicro(a.free, 6), held: fromMicro(a.held, 6), unsettled: fromMicro(a.unsettled, 6),
        refundPending: a.frozen, wallet: a.wallet || null, rate: fromMicro(rateM, 6), trial: trialed ? fromMicro(trialed, 6) : null, trialReason,
        deposits: ledger.deposits(a.id, 10).map((d) => ({ amount: fromMicro(BigInt(d.amount), 6), tx: d.tx, block: d.block, at: new Date(d.at).toISOString() })), sessions: ledger.sessions(a.id, 10)
        .map((s) => ({ ...s, paid: s.paid == null ? null : fromMicro(BigInt(s.paid), 6) })) };
    }],

    ["POST", /^\/v1\/sessions$/, true, async ({ who, body, req }) => {
      if (allowed && !allowed(who.account)) throw http(403, `this node is private: ask its operator to allow account ${who.account}`);
      let budget;
      try { budget = body.budget != null ? toMicro(body.budget) : body.seconds != null ? BigInt(Math.floor(Number(body.seconds))) * rateM : toMicro("0.24"); }
      catch (e) { throw http(400, e.message); }
      const acct = ledger.ensure(who.account, who.pub);
      grant(acct, req);
      const { s } = await openFor({ account: acct.id, worker: String(body.worker ?? "shell"), budget, source: SOURCES.has(String(body.source)) ? String(body.source) : "api" });
      return { session: s.row.id, currency, worker: s.row.worker, image: s.box.image, rate: fromMicro(rateM, 6), budget: fromMicro(budget, 6), maxSeconds: s.maxSeconds,
        opened: new Date(s.row.opened).toISOString(), node: key.id };
    }],

    ["POST", /^\/v1\/sessions\/(0x[0-9a-f]{64})\/exec$/, true, async ({ who, body, m, res }) => {
      const s = owned(m[1], who);
      if (s.running) throw http(409, "a command is already running in this session");
      const cmd = String(body.cmd ?? "");
      if (!cmd || cmd.length > 8192) throw http(400, "cmd must be a non-empty string of at most 8192 characters");
      touch(s);
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
      // a reader that does not keep up pauses the command instead of piling its output up in the node's memory
      let waiting = false;
      const send = (o) => {
        if (res.writableEnded) return;
        if (!res.write(JSON.stringify(o) + "\n") && !waiting && s.running?.pause) {
          waiting = true; s.running.pause();
          res.once("drain", () => { waiting = false; s.running?.resume?.(); });
        }
      };
      const t0 = Date.now();
      s.running = runner.exec(s.box, cmd, { onData: (k, b) => { s.hash.update(b); send({ t: k, d: b.toString("base64") }); } });
      res.on("close", () => { if (!res.writableFinished) s.running?.kill(); });
      const r = await s.running.done;
      s.running = null;
      s.execs.push({ sha256: cmdHash(cmd), code: r.code, signal: r.signal });
      touch(s);
      send({ t: "exit", code: r.code, signal: r.signal, ms: Date.now() - t0, ...(s.closing || !live.has(m[1]) ? { closed: true } : {}) });
      res.end();
      return STREAMED;
    }],

    ["POST", /^\/v1\/sessions\/(0x[0-9a-f]{64})\/stop$/, true, async ({ who, m }) => {
      const row = ledger.session(m[1]);
      if (!row || row.account !== who.account) throw http(404, "no such session");
      if (row.status !== "open") return { receipt: JSON.parse(row.receipt) };
      return { receipt: await close(m[1], "completed") };
    }],

    ["GET", /^\/v1\/sessions\/(0x[0-9a-f]{64})$/, true, async ({ who, m }) => {
      const row = ledger.session(m[1]);
      if (!row || row.account !== who.account) throw http(404, "no such session");
      const s = live.get(m[1]);
      return { session: row.id, status: row.status, worker: row.worker, opened: new Date(row.opened).toISOString(),
        elapsed: s ? Math.floor((Date.now() - row.opened) / 1000) : row.seconds, maxSeconds: s?.maxSeconds ?? null,
        receipt: row.receipt ? JSON.parse(row.receipt) : null };
    }],

    // ---------- schedules ----------
    ["GET", /^\/v1\/schedules$/, true, async ({ who }) => ({ schedules: ledger.schedules(who.account).filter((x) => x.state !== "deleted").map(schedView) })],
    ["POST", /^\/v1\/schedules$/, true, async ({ who, body }) => {
      if (allowed && !allowed(who.account)) throw http(403, "this node is private");
      const cmd = String(body.cmd ?? ""), worker = String(body.worker ?? "shell"), name = String(body.name || "agent").replace(/[^\w .:-]/g, "").slice(0, 40) || "agent";
      if (!cmd || cmd.length > 8192) throw http(400, "cmd must be a non-empty string of at most 8192 characters");
      if (!Object.hasOwn(runner.images, worker)) throw http(400, `unknown worker "${worker}"`);
      const everyMin = Math.floor(Number(body.every ?? 10));
      if (!(everyMin >= minEvery && everyMin <= 1440)) throw http(400, `every must be between ${minEvery} and 1440 minutes`);
      let untilAt = null;
      if (body.until) { untilAt = Date.parse(body.until); if (!(untilAt > Date.now() && untilAt < Date.now() + 7 * 864e5)) throw http(400, "until must be a time within the next 7 days"); }
      let budget, cap;
      try { budget = toMicro(String(body.budget ?? "0.004")); cap = toMicro(String(body.cap ?? "1")); } catch (e) { throw http(400, e.message); }
      if (budget < minBudgetM || budget > maxBudgetM) throw http(400, `budget per run must be ${fromMicro(minBudgetM, 6)}..${fromMicro(maxBudgetM, 6)}`);
      if (cap < budget || cap > dailyCapM) throw http(400, `daily cap must be between the budget per run and ${fromMicro(dailyCapM, 6)} ${currency}`);
      ledger.ensure(who.account, who.pub);
      const sc = ledger.addSchedule({ id: "0x" + randomBytes(16).toString("hex"), account: who.account, name, worker, cmd, everyMin, untilAt, budget, cap, maxPerAccount: maxSchedules });
      log(`schedule ${sc.id.slice(0, 10)} every ${everyMin}m cap ${fromMicro(cap, 6)} acct ${who.account.slice(0, 10)}`);
      return schedView(sc);
    }],
    ["POST", /^\/v1\/schedules\/(0x[0-9a-f]{32})\/(pause|resume|delete)$/, true, async ({ who, m }) => {
      const sc = mySchedule(m[1], who);
      if (m[2] === "delete") { ledger.deleteSchedule(sc.id); return { id: sc.id, deleted: true }; }
      if (m[2] === "pause") ledger.setScheduleState(sc.id, "paused", "paused by you", sc.next_at);
      else { if (sc.state === "done") throw http(409, "the watch window has ended; create a new schedule"); ledger.setScheduleState(sc.id, "running", null, Date.now()); }
      return schedView(ledger.schedule(sc.id));
    }],
    ["GET", /^\/v1\/settlements$/, false, async () => ({ settlements: ledger.settlements(20).map((x) => ({ account: x.account, amount: fromMicro(BigInt(x.amount), 6), tx: x.tx, at: new Date(x.at).toISOString() })) })],

    // ---------- internal (website on loopback, shared key; anything through the proxy is refused) ----------
    // link: the website checked a wallet signature saying "link wallet W to SHIKIGAMI account A"
    ["POST", /^\/v1\/internal\/link$/, false, async ({ body, req }) => {
      internal(req);
      const account = String(body.account || "").toLowerCase(), wallet = String(body.wallet || "").toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(account) || !/^0x[0-9a-f]{40}$/.test(wallet)) throw http(400, "bad account or wallet");
      ledger.link(wallet, account); log(`link ${wallet.slice(0, 10)} -> ${account.slice(0, 10)}`);
      return { wallet, account };
    }],
    ["GET", /^\/v1\/internal\/links$/, false, async ({ req }) => { internal(req); return { links: ledger.links() }; }],
    // holder: the website read the token balance and sets today's free credit for that tier (once per UTC day)
    ["POST", /^\/v1\/internal\/holder$/, false, async ({ body, req }) => {
      internal(req);
      const account = String(body.account || "").toLowerCase(), note = String(body.note || "").slice(0, 80);
      if (!/^0x[0-9a-f]{40}$/.test(account)) throw http(400, "bad account");
      let amount; try { amount = toMicro(String(body.amount)); } catch (e) { throw http(400, e.message); }
      if (amount < 0n || amount > toMicro("5")) throw http(400, "amount out of range");
      const got = ledger.holderDay(account, amount, note);
      if (got) log(`holder ${fromMicro(got, 6)} to ${account.slice(0, 10)} (${note})`);
      return { account, credited: fromMicro(got, 6) };
    }],

    ["GET", /^\/v1\/receipts\/(0x[0-9a-f]{64})$/, false, async ({ m }) => {
      const row = ledger.session(m[1]);
      if (!row?.receipt) throw http(404, "no receipt for that session (it may still be open)");
      return JSON.parse(row.receipt);
    }],
  ];

  function owned(id, who) {
    const s = live.get(id);
    if (!s || s.row.account !== who.account) {
      const row = ledger.session(id);
      if (row && row.account === who.account) throw http(409, `session is ${row.status}`);
      throw http(404, "no such session");
    }
    if (s.closing) throw http(409, "session is closing");
    return s;
  }

  // per-address request budget. Behind the local reverse proxy every request comes from loopback,
  // so the first X-Forwarded-For hop is used then, and only then.
  // keyed by clientKey (IPv6 by /64), pruned every minute and whenever it grows past MAX_HITS
  const hits = new Map(), MAX_HITS = 50_000;
  const prune = () => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); };
  const sweep = setInterval(prune, 60_000); sweep.unref();
  const clientOf = (req) => {
    const ra = req.socket.remoteAddress || "";
    const loop = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
    const fwd = loop ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
    return fwd || ra;
  };
  const limited = (req) => {
    if (!rateLimit) return false;
    const k = clientKey(clientOf(req)), now = Date.now();
    let h = hits.get(k);
    if (!h || h.reset < now) {
      if (hits.size >= MAX_HITS) { prune(); if (hits.size >= MAX_HITS) hits.delete(hits.keys().next().value); }
      h = { n: 0, reset: now + 60_000 }; hits.set(k, h);
    }
    return ++h.n > rateLimit;
  };

  const server = createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    if (limited(req)) { res.setHeader("retry-after", "60"); json(res, 429, { error: "too many requests, slow down" }); req.resume(); return; }
    let matched;
    for (const r of routes) { const m = r[0] === req.method && path.match(r[1]); if (m) { matched = [r, m]; break; } }
    // public GET data (node, stats, receipts, deposits) may be read by the website from another origin; signed routes stay same-origin only
    if (req.method === "GET" && matched && !matched[0][2]) res.setHeader("access-control-allow-origin", "*");
    try {
      if (!matched) throw http(404, "not found");
      const raw = await readBody(req);
      const [[, , signed, fn], m] = matched;
      let who = null;
      if (signed) { who = check(req, raw); if (who.error) throw http(401, who.error); }
      let body = {};
      if (raw.length) { try { body = JSON.parse(raw); } catch { throw http(400, "body must be JSON"); } }
      const out = await fn({ who, body, m, req, res });
      if (out !== STREAMED) json(res, 200, out);
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      if (!e.status) log("error " + (e.stack || e.message));
      json(res, e.status ?? 500, { error: e.status ? e.message : "internal error" });
    }
  });
  server.requestTimeout = 0; // exec streams can run as long as the session's budget allows
  server.headersTimeout = 15_000;

  return { server, recover, close, closeAccount, checkpoint, live, tick, openFor,
    async shutdown() {
      clearInterval(schedTimer); clearInterval(ckptTimer); clearInterval(sweep);
      for (const id of [...live.keys()]) await close(id, "node_shutdown").catch((e) => log("shutdown: " + e.message));
    } };
}

const STREAMED = Symbol("streamed");
const http = (status, message) => Object.assign(new Error(message), { status });
const json = (res, status, o) => { const b = JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)); res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(b); };
function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    const timer = setTimeout(() => { reject(http(408, "request body took too long")); req.destroy(); }, BODY_TIMEOUT_MS); timer.unref?.();
    req.on("data", (b) => { n += b.length; if (n > MAX_BODY) { clearTimeout(timer); reject(http(413, "body too large")); req.destroy(); } else parts.push(b); });
    req.on("end", () => { clearTimeout(timer); resolve(Buffer.concat(parts).toString("utf8")); });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.on("close", () => clearTimeout(timer));
  });
}
