// Ledger: accounts, held funds, sessions, schedules in SQLite (node:sqlite). All money is integer micro-USDG.
// Two kinds of money per account:
//   balance  USDG deposited in the on-chain ShikigamiVault. What sessions spend from it becomes `unsettled` until the
//            settler charges it on chain (ShikigamiVault.settle). Only this money is ever settled.
//   free     free credit (new-account trial, daily holder seconds). Spent first, never settled, never refundable.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const DAY = () => new Date().toISOString().slice(0, 10);

export function openLedger(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, pub TEXT NOT NULL, balance INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS credits (
      n INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, worker TEXT NOT NULL, rate INTEGER NOT NULL, budget INTEGER NOT NULL,
      opened INTEGER NOT NULL, closed INTEGER, seconds INTEGER, paid INTEGER, status TEXT NOT NULL, receipt TEXT);
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account, status);
    CREATE TABLE IF NOT EXISTS deposits (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, sender TEXT NOT NULL, amount INTEGER NOT NULL, tx TEXT NOT NULL, block INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chain_events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, account TEXT NOT NULL, amount INTEGER NOT NULL, tx TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS settlements (
      n INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, amount INTEGER NOT NULL, tx TEXT, status TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL, worker TEXT NOT NULL, cmd TEXT NOT NULL,
      every_min INTEGER NOT NULL, until_at INTEGER, budget INTEGER NOT NULL, cap INTEGER NOT NULL,
      day TEXT, spent_day INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 0, runs_day INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, why TEXT, next_at INTEGER NOT NULL, last_session TEXT, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS schedules_due ON schedules(state, next_at);
    CREATE TABLE IF NOT EXISTS links (wallet TEXT PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL);
    -- holder credit: once per wallet per UTC day, whatever account the wallet is linked to
    CREATE TABLE IF NOT EXISTS holder_days (wallet TEXT NOT NULL, day TEXT NOT NULL, account TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (wallet, day));
    -- settlements the settler sent (or is about to send): usage is the unique on-chain id, so a resend can never charge twice
    CREATE TABLE IF NOT EXISTS settle_pending (usage TEXT PRIMARY KEY, account TEXT NOT NULL, amount INTEGER NOT NULL, tx TEXT,
      status TEXT NOT NULL, at INTEGER NOT NULL, sent INTEGER);
    CREATE INDEX IF NOT EXISTS settle_pending_status ON settle_pending(status, account);
  `);
  // columns added on top of the older schema (safe to run on an old file)
  const add = (t, c) => { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch {} };
  add("accounts", "free INTEGER NOT NULL DEFAULT 0");
  add("accounts", "unsettled INTEGER NOT NULL DEFAULT 0");
  add("accounts", "frozen INTEGER NOT NULL DEFAULT 0");
  add("accounts", "wallet TEXT");
  add("accounts", "holder_day TEXT");
  // vault money a refund already paid out while sessions still held it: absorbed by those sessions when they close
  add("accounts", "deficit INTEGER NOT NULL DEFAULT 0");
  add("sessions", "hold_free INTEGER NOT NULL DEFAULT 0");
  add("sessions", "hold_vault INTEGER NOT NULL DEFAULT 0");
  add("sessions", "paid_vault INTEGER NOT NULL DEFAULT 0");
  add("sessions", "source TEXT NOT NULL DEFAULT 'api'");

  const q = {
    get: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    ins: db.prepare("INSERT OR IGNORE INTO accounts (id, pub, created) VALUES (?, ?, ?)"),
    setPub: db.prepare("UPDATE accounts SET pub = ? WHERE id = ? AND pub = ''"),
    credit: db.prepare("UPDATE accounts SET balance = balance + ? WHERE id = ?"),
    creditFree: db.prepare("UPDATE accounts SET free = free + ? WHERE id = ?"),
    creditLog: db.prepare("INSERT INTO credits (account, amount, note, at) VALUES (?, ?, ?, ?)"),
    sIns: db.prepare("INSERT INTO sessions (id, account, worker, rate, budget, opened, status, hold_free, hold_vault, source) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)"),
    sGet: db.prepare("SELECT * FROM sessions WHERE id = ?"),
    sOpen: db.prepare("SELECT * FROM sessions WHERE status = 'open'"),
    sCount: db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE account = ? AND status = 'open'"),
    sClose: db.prepare("UPDATE sessions SET closed = ?, seconds = ?, paid = ?, paid_vault = ?, status = ?, receipt = ? WHERE id = ? AND status = 'open'"),
    vaultToday: db.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'open' THEN hold_vault ELSE paid_vault END), 0) AS s FROM sessions WHERE account = ? AND opened >= ?"),
    dGet: db.prepare("SELECT 1 FROM deposits WHERE id = ?"),
    dIns: db.prepare("INSERT INTO deposits (id, account, sender, amount, tx, block, at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    dList: db.prepare("SELECT amount, tx, block, at FROM deposits WHERE account = ? ORDER BY block DESC LIMIT ?"),
    eGet: db.prepare("SELECT 1 FROM chain_events WHERE id = ?"),
    eIns: db.prepare("INSERT INTO chain_events (id, kind, account, amount, tx, at) VALUES (?, ?, ?, ?, ?, ?)"),
    mGet: db.prepare("SELECT v FROM meta WHERE k = ?"),
    mDel: db.prepare("DELETE FROM meta WHERE k = ?"),
    mSet: db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
    tGiven: db.prepare("SELECT 1 FROM credits WHERE account = ? AND note LIKE 'trial%' LIMIT 1"),
    tDay: db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM credits WHERE note LIKE 'trial%' AND at > ?"),
    tIp: db.prepare("SELECT COUNT(*) AS n FROM credits WHERE note = ? AND at > ?"),
    stS: db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(seconds), 0) AS secs, COALESCE(SUM(paid), 0) AS paid FROM sessions WHERE status != 'open'"),
    stToday: db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(seconds), 0) AS secs FROM sessions WHERE status != 'open' AND closed >= ?"),
    stD: db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM deposits"),
    stA: db.prepare("SELECT COUNT(*) AS n FROM accounts"),
    stSet: db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM settlements WHERE status = 'done'"),
    stSch: db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE state = 'running'"),
    stHold: db.prepare("SELECT COUNT(*) AS n FROM links"),
    stR: db.prepare("SELECT id, worker, seconds, paid, paid_vault, closed, source FROM sessions WHERE status != 'open' AND seconds > 0 ORDER BY closed DESC LIMIT ?"),
    sList: db.prepare("SELECT id, worker, opened, closed, seconds, paid, status, source FROM sessions WHERE account = ? ORDER BY opened DESC LIMIT ?"),
    // what is still to settle: unsettled minus what a pending settlement already covers; refund-pending accounts first
    unsettled: db.prepare(`SELECT id, frozen, unsettled - COALESCE((SELECT SUM(amount) FROM settle_pending p WHERE p.account = a.id AND p.status = 'pending'), 0) AS due
      FROM accounts a WHERE unsettled > 0 AND due > 0 ORDER BY frozen DESC, due DESC LIMIT ?`),
    pAll: db.prepare("SELECT * FROM settle_pending WHERE status = 'pending' ORDER BY at"),
    pGet: db.prepare("SELECT * FROM settle_pending WHERE usage = ?"),
    pIns: db.prepare("INSERT INTO settle_pending (usage, account, amount, status, at) VALUES (?, ?, ?, 'pending', ?)"),
    pTx: db.prepare("UPDATE settle_pending SET tx = ?, sent = ? WHERE usage = ? AND status = 'pending'"),
    pState: db.prepare("UPDATE settle_pending SET status = ?, tx = COALESCE(?, tx) WHERE usage = ? AND status = 'pending'"),
    hdGet: db.prepare("SELECT 1 FROM holder_days WHERE wallet = ? AND day = ?"),
    hdIns: db.prepare("INSERT INTO holder_days (wallet, day, account, amount, at) VALUES (?, ?, ?, ?, ?)"),
    frozenOpen: db.prepare("SELECT DISTINCT s.account FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.status = 'open' AND a.frozen = 1"),
    heldVault: db.prepare("SELECT COALESCE(SUM(hold_vault), 0) AS s FROM sessions WHERE account = ? AND status = 'open'"),
    vaultMoney: db.prepare("SELECT COALESCE(SUM(balance), 0) + COALESCE(SUM(held), 0) + COALESCE(SUM(unsettled), 0) AS s FROM accounts"),
    setIns: db.prepare("INSERT INTO settlements (account, amount, tx, status, at) VALUES (?, ?, ?, ?, ?)"),
    setList: db.prepare("SELECT account, amount, tx, at FROM settlements WHERE status = 'done' ORDER BY n DESC LIMIT ?"),
    // schedules
    schIns: db.prepare("INSERT INTO schedules (id, account, name, worker, cmd, every_min, until_at, budget, cap, day, state, next_at, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)"),
    schGet: db.prepare("SELECT * FROM schedules WHERE id = ?"),
    schList: db.prepare("SELECT * FROM schedules WHERE account = ? ORDER BY created DESC"),
    schDue: db.prepare("SELECT * FROM schedules WHERE state = 'running' AND next_at <= ? ORDER BY next_at LIMIT ?"),
    schCount: db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE account = ? AND state != 'deleted'"),
    schState: db.prepare("UPDATE schedules SET state = ?, why = ?, next_at = ? WHERE id = ?"),
    schRan: db.prepare("UPDATE schedules SET day = ?, spent_day = ?, runs = runs + 1, runs_day = ?, last_session = ?, next_at = ? WHERE id = ?"),
    schDel: db.prepare("DELETE FROM schedules WHERE id = ?"),
    // holders
    lGet: db.prepare("SELECT * FROM links WHERE wallet = ?"),
    lSet: db.prepare("INSERT INTO links (wallet, account, at) VALUES (?, ?, ?) ON CONFLICT(wallet) DO UPDATE SET account = excluded.account, at = excluded.at"),
    lAll: db.prepare("SELECT wallet, account FROM links"),
    unlinkAcct: db.prepare("UPDATE accounts SET wallet = NULL WHERE wallet = ? AND id != ?"),
    setWallet: db.prepare("UPDATE accounts SET wallet = ? WHERE id = ?"),
  };
  const tx_ = (fn) => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const big = (r) => r && { ...r, balance: BigInt(r.balance), held: BigInt(r.held), free: BigInt(r.free), unsettled: BigInt(r.unsettled), deficit: BigInt(r.deficit ?? 0), frozen: !!r.frozen };
  const min = (a, b) => (a < b ? a : b);
  const startOfDay = () => Date.parse(DAY() + "T00:00:00Z");
  const err = (status, m) => Object.assign(new Error(m), { status });

  return {
    account: (id) => big(q.get.get(id)),
    /** A one-time free trial for a new account, capped per client (hashed address) and per day across the node. Goes to `free`. */
    trial(id, amount, client, { perClient = 2, dayCap = 0n } = {}) {
      return tx_(() => {
        if (q.tGiven.get(id)) return 0n;
        const since = Date.now() - 864e5, note = "trial " + client;
        if (dayCap && BigInt(q.tDay.get(since).s) + amount > dayCap) return 0n;
        if (q.tIp.get(note, since).n >= perClient) return 0n;
        q.creditFree.run(amount, id); q.creditLog.run(id, amount, note, Date.now());
        return amount;
      });
    },
    /**
     * Read-only twin of trial(): why `id` would get no trial right now. "given" (already had one), "daily_pool_empty"
     * (the node-wide day cap would be passed), "network_limit" (this client address used its trials), or null (eligible).
     */
    trialStatus(id, amount, client, { perClient = 2, dayCap = 0n } = {}) {
      if (q.tGiven.get(id)) return "given";
      const since = Date.now() - 864e5;
      if (dayCap && BigInt(q.tDay.get(since).s) + BigInt(amount) > BigInt(dayCap)) return "daily_pool_empty";
      if (q.tIp.get("trial " + client, since).n >= perClient) return "network_limit";
      return null;
    },
    stats(recent = 8) {
      const s = q.stS.get(), d = q.stD.get(), t = q.stToday.get(startOfDay());
      return { sessions: s.n, seconds: s.secs, paid: BigInt(s.paid), deposits: d.n, deposited: BigInt(d.s), accounts: q.stA.get().n,
        today: { sessions: t.n, seconds: t.secs }, settled: BigInt(q.stSet.get().s), schedules: q.stSch.get().n, holders: q.stHold.get().n,
        recent: q.stR.all(recent) };
    },
    ensure: (id, pub) => { q.ins.run(id, pub, Date.now()); if (pub) q.setPub.run(pub, id); return big(q.get.get(id)); },
    /** Operator credit (tests, manual top-up). Free money: never settled on chain. */
    credit(id, amount, note = "") {
      return tx_(() => {
        if (!q.get.get(id)) throw new Error("unknown account (it is created on its first request)");
        q.creditFree.run(amount, id); q.creditLog.run(id, amount, note, Date.now());
        return big(q.get.get(id));
      });
    },
    /**
     * Holds `budget`: free credit first, the rest from the vault balance. Refuses when the account has a refund pending,
     * when the vault part is short, or when it would push today's vault spending above `dailyCap` (the on-chain settle cap).
     */
    openSession({ id, account, worker, rate, budget, opened, source = "api", dailyCap = 0n }) {
      return tx_(() => {
        const a = big(q.get.get(account));
        if (!a) throw err(404, "unknown account");
        if (a.frozen) throw err(423, "a refund is pending for this account; new sessions start again after it completes");
        const takeFree = a.free < budget ? a.free : budget, takeVault = budget - takeFree;
        if (takeVault > a.balance) throw err(402, "balance too low for that budget");
        if (takeVault > 0n && dailyCap > 0n && BigInt(q.vaultToday.get(account, startOfDay()).s) + takeVault > dailyCap)
          throw err(402, "daily vault spending cap reached for this account; it resets at 00:00 UTC");
        db.prepare("UPDATE accounts SET free = free - ?, balance = balance - ?, held = held + ? WHERE id = ?").run(takeFree, takeVault, budget, account);
        q.sIns.run(id, account, worker, rate, budget, opened, takeFree, takeVault, source);
        return q.sGet.get(id);
      });
    },
    /** Releases the hold: what was paid comes out of the free part first; the vault part paid becomes unsettled. Idempotent. */
    closeSession(id, { closed, seconds, paid, status, receipt }) {
      return tx_(() => {
        const s = q.sGet.get(id);
        if (!s || s.status !== "open") return s;
        const hf = BigInt(s.hold_free), hv = BigInt(s.hold_vault);
        const pf = paid < hf ? paid : hf, pv = paid - pf;
        // a refund already paid out vault money this session was holding: what it would hand back, then what it
        // would charge, has no USDG behind it any more, so it is written off instead of becoming balance/unsettled
        const acct = q.get.get(s.account);
        let back = hv - pv, charge = pv, d = BigInt(acct.deficit ?? 0);
        const w1 = min(d, back); back -= w1; d -= w1;
        const w2 = min(d, charge); charge -= w2; d -= w2;
        db.prepare("UPDATE accounts SET held = held - ?, free = free + ?, balance = balance + ?, unsettled = unsettled + ?, deficit = ? WHERE id = ?")
          .run(hf + hv, hf - pf, back, charge, d, s.account);
        q.sClose.run(closed, seconds, paid, pv, status, receipt, id);
        if (acct.frozen && charge > 0n) q.mSet.run("settle:wake", `${Date.now()}:${s.account}`);   // refund pending: charge it now
        return q.sGet.get(id);
      });
    },
    // An on-chain deposit, credited once per (tx, log index) even if the watcher sees it again.
    deposit({ id, account, sender, amount, tx, block }) {
      return tx_(() => {
        if (q.dGet.get(id)) return false;
        q.ins.run(account, "", Date.now());
        q.credit.run(amount, account);
        q.dIns.run(id, account, sender, amount, tx, block, Date.now());
        q.creditLog.run(account, amount, "deposit " + tx, Date.now());
        return true;
      });
    },
    /**
     * RefundRequested on chain: stop new sessions, and wake the settler (its own process, it polls `settle:wake`) so what
     * already ran is charged before the refund executes. The node also closes the account's open sessions (main.js).
     */
    refundRequested({ id, account, tx }) {
      return tx_(() => {
        if (q.eGet.get(id)) return false;
        q.ins.run(account, "", Date.now());
        db.prepare("UPDATE accounts SET frozen = 1 WHERE id = ?").run(account);
        q.eIns.run(id, "refund_requested", account, 0, tx, Date.now());
        q.mSet.run("settle:wake", `${Date.now()}:${account}`);
        return true;
      });
    },
    /** Accounts with a refund pending that still have open sessions (the node closes them). */
    frozenWithOpenSessions: () => q.frozenOpen.all().map((r) => r.account),
    /** Refund executed on chain: take it out of the balance; anything the settler missed is written off (the user keeps it). */
    refunded({ id, account, amount, tx }) {
      return tx_(() => {
        if (q.eGet.get(id)) return false;
        const a = big(q.get.get(account));
        if (a) {
          // the refund comes out of the free balance first; past that it took money open sessions were holding
          // (recorded as a deficit those sessions absorb when they close), and last anything still unsettled (written off)
          let rest = amount;
          const fromBal = min(rest, a.balance); rest -= fromBal;
          const heldVault = BigInt(q.heldVault.get(account).s) - a.deficit;
          const fromHeld = min(rest, heldVault > 0n ? heldVault : 0n); rest -= fromHeld;
          const fromUns = min(rest, a.unsettled); rest -= fromUns;
          db.prepare("UPDATE accounts SET balance = ?, unsettled = ?, deficit = ?, frozen = 0 WHERE id = ?")
            .run(a.balance - fromBal, a.unsettled - fromUns, a.deficit + fromHeld, account);
        }
        q.eIns.run(id, "refund", account, amount, tx, Date.now());
        return true;
      });
    },
    // settler
    /** What is left to settle per account (minus amounts already in a pending settlement), refund-pending first. */
    unsettled: (limit = 20) => q.unsettled.all(limit).map((r) => ({ account: r.id, amount: BigInt(r.due), frozen: !!r.frozen })),
    settled(account, amount, txHash) {
      return tx_(() => {
        db.prepare("UPDATE accounts SET unsettled = MAX(0, unsettled - ?) WHERE id = ?").run(amount, account);
        q.setIns.run(account, amount, txHash, "done", Date.now());
      });
    },
    // pending settlements: written before the transaction is sent, closed by usage id once the chain shows the result
    pendingSettlements: () => q.pAll.all().map((r) => ({ ...r, amount: BigInt(r.amount) })),
    addPending(rows) { return tx_(() => { for (const r of rows) q.pIns.run(r.usage, r.account, r.amount, Date.now()); }); },
    pendingSent(usages, txHash) { return tx_(() => { for (const u of usages) q.pTx.run(txHash, Date.now(), u); }); },
    /** The chain settled `usage`: take its amount out of unsettled, once. */
    pendingDone(usage, txHash = null) {
      return tx_(() => {
        const p = q.pGet.get(usage);
        if (!p || p.status !== "pending") return false;
        q.pState.run("done", txHash, usage);
        db.prepare("UPDATE accounts SET unsettled = MAX(0, unsettled - ?) WHERE id = ?").run(p.amount, p.account);
        q.setIns.run(p.account, p.amount, txHash ?? p.tx, "done", Date.now());
        return true;
      });
    },
    /** The chain refused `usage` (skipped or reverted): its amount is due again and is picked up under a new usage id. */
    pendingDropped: (usage) => q.pState.run("dropped", null, usage).changes > 0,
    /** Total vault money the ledger tracks (balance + held + unsettled over all accounts). */
    vaultMoney: () => BigInt(q.vaultMoney.get().s),
    /**
     * Binds the ledger to one vault. A different vault is refused while the ledger still tracks vault money from the
     * old one (those balances would become spendable without USDG behind them).
     */
    bindVault(vault) {
      const v = String(vault || "").toLowerCase(), cur = q.mGet.get("vault")?.v ?? null;
      if (!v || cur === v) return v;
      if (cur && this.vaultMoney() > 0n)
        throw new Error(`this ledger belongs to vault ${cur} and still tracks ${this.vaultMoney()} micro-USDG from it; refusing to switch to ${v}`);
      q.mSet.run("vault", v);
      return v;
    },
    settlements: (limit = 20) => q.setList.all(limit),
    // schedules
    addSchedule({ id, account, name, worker, cmd, everyMin, untilAt, budget, cap, maxPerAccount = 10 }) {
      return tx_(() => {
        if (q.schCount.get(account).n >= maxPerAccount) throw err(429, `at most ${maxPerAccount} schedules per account`);
        const now = Date.now();
        q.schIns.run(id, account, name, worker, cmd, everyMin, untilAt ?? null, budget, cap, DAY(), now, now);
        return q.schGet.get(id);
      });
    },
    schedule: (id) => q.schGet.get(id),
    schedules: (account) => q.schList.all(account),
    dueSchedules: (limit = 10) => q.schDue.all(Date.now(), limit),
    setScheduleState: (id, state, why = null, nextAt = Date.now()) => q.schState.run(state, why, nextAt, id),
    deleteSchedule: (id) => q.schDel.run(id),
    scheduleRan(s, { session, paid, nextAt }) {
      const day = DAY(), same = s.day === day;
      const spent = (same ? BigInt(s.spent_day) : 0n) + paid, runsDay = (same ? s.runs_day : 0) + 1;
      q.schRan.run(day, spent, runsDay, session, nextAt, s.id);
      return { spent, runsDay };
    },
    // holders: one account per wallet; the website verifies the wallet signature before calling link()
    link(wallet, account) {
      return tx_(() => {
        q.ins.run(account, "", Date.now());
        const prev = q.lGet.get(wallet);
        if (prev && prev.account !== account) q.setWallet.run(null, prev.account);
        q.lSet.run(wallet, account, Date.now());
        q.setWallet.run(wallet, account);
        return true;
      });
    },
    links: () => q.lAll.all(),
    /**
     * Sets today's holder free credit to `amount` (top-up, not add), once per UTC day per account AND once per UTC day per
     * wallet: relinking the same wallet to other accounts the same day gets nothing. `wallet` defaults to the account's link.
     */
    holderDay(account, amount, note, wallet = null) {
      return tx_(() => {
        const a = big(q.get.get(account)), day = DAY();
        const w = String(wallet || a?.wallet || "").toLowerCase();
        if (!a || !w || a.holder_day === day || amount <= 0n) return 0n;
        if (q.hdGet.get(w, day)) return 0n;
        const add = amount > a.free ? amount - a.free : 0n;   // unused free credit does not pile up day after day
        db.prepare("UPDATE accounts SET free = free + ?, holder_day = ? WHERE id = ?").run(add, day, account);
        q.hdIns.run(w, day, account, add, Date.now());
        if (add) q.creditLog.run(account, add, "holder " + note, Date.now());
        return add;
      });
    },
    deposits: (account, limit = 10) => q.dList.all(account, limit),
    meta: (k) => q.mGet.get(k)?.v ?? null,
    setMeta: (k, v) => q.mSet.run(k, String(v)),
    delMeta: (k) => q.mDel.run(k).changes > 0,
    session: (id) => q.sGet.get(id),
    openSessions: () => q.sOpen.all(),
    countOpen: (account) => q.sCount.get(account).n,
    sessions: (account, limit = 20) => q.sList.all(account, limit),
    close: () => db.close(),
  };
}
