#!/usr/bin/env node
// Shikigami node.
//   node server/main.js                          serve the API
//   node server/main.js credit <account> <USDG>  add funds to an account (operator only, runs against the local ledger)
//   node server/main.js account <account>        show an account
// Config (env): SHIKI_HOST 127.0.0.1, SHIKI_PORT 8787, SHIKI_DATA ./data, SHIKI_RATE 0.0004,
//   SHIKI_RUNNER docker|bwrap|process (bwrap: SHIKI_BOXES dir, SHIKI_SECCOMP bpf file, SHIKI_PYTHON / SHIKI_NODE_BIN dirs), SHIKI_NETWORK none, SHIKI_MEMORY 512m, SHIKI_CPUS 1,
//   SHIKI_PIDS 256, SHIKI_DOCKER_RUNTIME (e.g. runsc for gVisor), SHIKI_MAX_SESSIONS 20, SHIKI_MAX_PER_ACCOUNT 3, SHIKI_IDLE 300, SHIKI_MAX_BUDGET 10, SHIKI_CURRENCY USDG,
//   SHIKI_TRIAL 0.02 (free credit for a new account, once; SHIKI_TRIAL_PER_CLIENT 2 per address per day, SHIKI_TRIAL_DAY 1 USDG per day in all),
//   SHIKI_RATE_LIMIT 240 (requests per minute per client address, 0 = off)
// On-chain deposits (all four to enable): SHIKI_CHAIN_RPC, SHIKI_CHAIN_ID, SHIKI_VAULT, SHIKI_VAULT_FROM (deploy block),
//   plus SHIKI_TOKEN (shown to depositors) and SHIKI_CONFIRMATIONS (default 3)
import { join, resolve } from "node:path";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { nodeKey } from "../src/receipt.js";
import { toMicro, fromMicro } from "../src/index.js";
import { openLedger } from "./ledger.js";
import { dockerRunner, bwrapRunner, processRunner } from "./runner.js";
import { createApp } from "./app.js";
import { watchDeposits } from "./deposits.js";

const env = process.env;
const data = resolve(env.SHIKI_DATA || "data");
const ledger = openLedger(join(data, "ledger.db"));
const [cmd, ...args] = process.argv.slice(2);
// Private mode (SHIKI_PRIVATE=1): only accounts listed in data/allow.txt may open sessions; edit it with allow/deny.
const ALLOW = join(data, "allow.txt");
const readAllow = () => new Set((existsSync(ALLOW) ? readFileSync(ALLOW, "utf8") : "").split(/\s+/).filter((x) => /^0x[0-9a-f]{40}$/.test(x)));
if (cmd === "allow" || cmd === "deny") {
  const acct = (args[0] ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(acct)) { console.error(`usage: ${cmd} <account 0x…40 hex>`); process.exit(2); }
  const set = readAllow(); cmd === "allow" ? set.add(acct) : set.delete(acct);
  writeFileSync(ALLOW, [...set].join("\n") + "\n", { mode: 0o600 });
  console.log(`${cmd === "allow" ? "allowed" : "removed"} ${acct} · ${set.size} account(s) on the list`);
  process.exit(0);
}

if (cmd === "credit") {
  const [account, amount, ...note] = args;
  if (!/^0x[0-9a-f]{40}$/.test(account ?? "") || !amount) { console.error("usage: credit <account 0x…40 hex> <USDG> [note]"); process.exit(2); }
  const a = ledger.credit(account, toMicro(amount), note.join(" "));
  const cur = env.SHIKI_CURRENCY || "USDG";
  console.log(`credited ${amount} ${cur} · ${a.id} balance ${fromMicro(a.balance, 6)} ${cur}`);
  process.exit(0);
}
if (cmd === "account") {
  const a = ledger.account(args[0] ?? "");
  if (!a) { console.error("no such account"); process.exit(1); }
  const cur = env.SHIKI_CURRENCY || "USDG";
  console.log(`${a.id}\nbalance ${fromMicro(a.balance, 6)} ${cur}\nheld    ${fromMicro(a.held, 6)} ${cur}`);
  process.exit(0);
}
if (cmd) { console.error(`unknown command "${cmd}"`); process.exit(2); }

const host = env.SHIKI_HOST || "127.0.0.1", port = Number(env.SHIKI_PORT || 8787);
const kind = env.SHIKI_RUNNER || "docker";
if (kind === "process" && !["127.0.0.1", "::1", "localhost"].includes(host)) {
  console.error("refusing to start: the process runner has no isolation and may only listen on localhost");
  process.exit(1);
}
const bwrapWorkers = () => {
  const py = env.SHIKI_PYTHON, nd = env.SHIKI_NODE_BIN;   // dirs holding a python3 / node binary, mounted read-only
  return {
    python: { label: env.SHIKI_PYTHON_LABEL || "python3", path: py ? [py] : [] },
    node: { label: env.SHIKI_NODE_LABEL || "node", path: nd ? [nd] : [] },
    shell: { label: "sh", path: [] },
  };
};
const runner = kind === "process" ? processRunner()
  : kind === "bwrap" ? bwrapRunner({ root: env.SHIKI_BOXES || join(data, "boxes"), workers: bwrapWorkers(), seccomp: env.SHIKI_SECCOMP || "",
    nproc: Number(env.SHIKI_PIDS || 64), extraRo: (env.SHIKI_RO || "").split(",").filter(Boolean),
    memory: env.SHIKI_SESSION_MEMORY_MB ? Number(env.SHIKI_SESSION_MEMORY_MB) * 1024 * 1024 : 0 })
  : dockerRunner({ network: env.SHIKI_NETWORK || "none", memory: env.SHIKI_MEMORY || "512m", cpus: env.SHIKI_CPUS || "1",
    pids: Number(env.SHIKI_PIDS || 256), runtime: env.SHIKI_DOCKER_RUNTIME || "" });
const key = nodeKey(data);
const currency = env.SHIKI_CURRENCY || "USDG";
const deposit = env.SHIKI_VAULT && env.SHIKI_CHAIN_RPC ? {
  chainId: Number(env.SHIKI_CHAIN_ID || 4663), vault: env.SHIKI_VAULT, token: env.SHIKI_TOKEN || null, currency,
  decimals: 6, confirmations: Number(env.SHIKI_CONFIRMATIONS || 3), method: "deposit(bytes20 account, uint256 amount)",
  fundUrl: env.SHIKI_FUND_URL || null } : null;
const app = createApp({
  ledger, runner, key,
  trial: Number(env.SHIKI_TRIAL || 0) > 0 ? { amount: toMicro(env.SHIKI_TRIAL), perClient: Number(env.SHIKI_TRIAL_PER_CLIENT || 2), dayCap: toMicro(env.SHIKI_TRIAL_DAY || "1") } : null,
  rate: env.SHIKI_RATE || "0.0004",
  maxSessions: Number(env.SHIKI_MAX_SESSIONS || 20), maxPerAccount: Number(env.SHIKI_MAX_PER_ACCOUNT || 3), rateLimit: Number(env.SHIKI_RATE_LIMIT ?? 240),
  idleSeconds: Number(env.SHIKI_IDLE || 300), maxBudget: env.SHIKI_MAX_BUDGET || "10", currency, deposit,
  allowed: env.SHIKI_PRIVATE === "1" ? (a) => readAllow().has(a) : null,
  internalKey: env.SHIKI_INTERNAL_KEY || "",   // shared with the website for wallet links + holder credits (loopback only)
  dailyCap: env.SHIKI_DAILY_CAP || "5",        // must equal the ShikigamiVault dailyCap: vault spending per account per UTC day
  maxSchedules: Number(env.SHIKI_MAX_SCHEDULES || 10), minEvery: Number(env.SHIKI_MIN_EVERY || 1),
  log: (s) => console.log(new Date().toISOString(), s),
});
const rec = await app.recover();
if (rec.swept || rec.refunded) console.log(`recovered: removed ${rec.swept} stray sandboxes, refunded ${rec.refunded} interrupted sessions`);
let watcher = null, refundSweep = null;
if (deposit) {
  // one ledger, one vault: balances credited from an old vault must never become spendable against a new one
  try { ledger.bindVault(deposit.vault); }
  catch (e) { console.error(`refusing to start: ${e.message}. Let the old vault's balances settle/refund first, or use a fresh SHIKI_DATA.`); process.exit(1); }
  const stamp = (s) => console.log(new Date().toISOString(), s);
  // a refund was requested: close the account's open sessions now (charging the seconds they used) so the settler,
  // woken through the ledger, charges them on chain before the refund can execute (REFUND_DELAY)
  const closeAccount = (account) => Promise.resolve().then(() => app.closeAccount?.(account)).catch((e) => stamp(`close sessions of ${account.slice(0, 10)}: ${e.message}`));
  watcher = watchDeposits({ ledger, rpc: env.SHIKI_CHAIN_RPC, vault: deposit.vault, from: Number(env.SHIKI_VAULT_FROM || 0),
    confirmations: deposit.confirmations, onRefundRequest: (account) => closeAccount(account), log: stamp }).start();
  // safety net: a session still open on an account with a refund pending is closed too
  refundSweep = setInterval(() => { for (const a of ledger.frozenWithOpenSessions()) closeAccount(a); }, 30_000);
  refundSweep.unref?.();
  console.log(`watching deposits on chain ${deposit.chainId} vault ${deposit.vault}`);
}
app.server.listen(port, host, () => console.log(`shikigami node ${key.id} · ${kind} runner · ${env.SHIKI_PRIVATE === "1" ? "private" : "public"} · http://${host}:${port}`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => {
  console.log("shutting down, closing open sessions");
  app.server.close();
  watcher?.stop(); clearInterval(refundSweep);
  await app.shutdown();
  ledger.close();
  process.exit(0);
});
