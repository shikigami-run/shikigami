// Shikigami as an MCP server: any MCP client (Claude Code, Claude Desktop, Cursor, ...) gets tools to rent a sealed
// sandbox by the second, run code in it, and get back the output with a signed, verified receipt.
// Transport: stdio, newline-delimited JSON-RPC 2.0. No dependencies. stdout carries protocol messages only.
//
//   shikigami mcp [--cloud <url>] [--max-budget 0.10] [--max-daily 0.10] [--allow-path <dir>]... [--allow-dotfiles]
//
// The account is the local ed25519 key in SHIKI_HOME (~/.shikigami), the same one the CLI uses.
// --max-budget caps what a single tool call may hold, so an agent cannot spend more than you allow per run.
// --max-daily caps the daily spend of any schedule the agent creates (default: the --max-budget value).
// Files the agent uploads with local_path must be inside the directory the server was started in (or an --allow-path
// directory), never inside SHIKI_HOME, and not dotfiles (.env, .ssh, .git...) unless --allow-dotfiles is given.
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, mkdirSync, statSync, realpathSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { client, DEFAULT_CLOUD, scanUrl } from "./cloud.js";
import { verifyReceipt, home } from "./receipt.js";
import { receipts, quote, toMicro, fromMicro, DEFAULT_RATE } from "./index.js";

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const OUT_LIMIT = 20_000; // characters of stdout/stderr returned per stream
const UP_LIMIT = 512 * 1024; // bytes uploaded per call, all files together
const DOWN_LIMIT = 2 * 1024 * 1024; // bytes per output file
const INLINE_TEXT = 64 * 1024; // output files up to this size come back inline when they are text
const CHUNK = 5700; // raw bytes per upload exec; base64 plus the command stays under the node's 8192-character limit
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const idleText = (sec) => (sec > 0 ? (sec % 60 === 0 ? `${sec / 60} idle minute${sec === 60 ? "" : "s"}` : `${sec} idle seconds`) : "a few idle minutes");
export const instructions = (idleSeconds) => `Shikigami rents a sealed sandbox by the second (no network, no home directory) and pays for it in USDG from this machine's Shikigami account.
Use shiki_run for a one-shot job: code or a command, optional input files, optional output files to bring back, one receipt.
For multi-step work (install, run, inspect, run again) use shiki_session_open, then shiki_exec as many times as needed (files in /work persist between calls), then shiki_session_close. A session is billed for every second it is open, including time between calls, so close it as soon as you are done; the node closes it after ${idleText(idleSeconds)}.
Every run returns stdout, stderr, the exit code, the seconds billed, the amount paid and refunded, and a receipt that has already been verified.
Check shiki_account first if a run fails for lack of balance. New accounts start with a small free trial.
To keep working while the user is away, shiki_schedule runs a command every N minutes (or until a time) on the node, each run metered and receipted, stopping at the daily cap. Schedules live on the node: they keep running after this client exits, until paused or deleted, until their end time, or each day until their daily cap. shiki_schedules shows them; shiki_schedule_action pauses, resumes or deletes one.`;

const shq = (a) => "'" + String(a).replace(/'/g, "'\\''") + "'";
const cut = (s) => (s.length > OUT_LIMIT ? s.slice(0, OUT_LIMIT) + `\n[... ${s.length - OUT_LIMIT} more characters not shown]` : s);
const amt = (s) => String(s).split(" ")[0];

const FILES_IN = { type: "array", description: "Files to place in /work before running. Each item gives a relative path and either text content or a local_path on this machine (inside the directory this server runs in; no dotfiles such as .env). 512 KB in total.",
  items: { type: "object", properties: { path: { type: "string", description: "Relative path inside /work, e.g. data/input.csv" }, content: { type: "string", description: "Text content of the file." }, local_path: { type: "string", description: "A file on this machine to upload instead of content." } }, required: ["path"], additionalProperties: false } };
const FILES_OUT = { type: "array", items: { type: "string" }, description: "Relative paths in /work to bring back after the run, e.g. [\"out/chart.png\"]. Saved under ~/.shikigami/files/<session>/; text files up to 64 KB are also returned inline. 2 MB per file." };
const CODE = { type: "string", description: "Source code to run. Runs with python3 for worker python, node for worker node, sh for worker shell. Long code is uploaded as a file first." };
const COMMAND = { type: "string", description: "A shell command line to run instead of code, run from /work, e.g. \"pip list\" or \"python3 main.py\"." };
const BUDGET = { type: "string", description: "Most USDG this may spend, e.g. \"0.02\" (50 seconds at 0.0004/s). Unused budget is refunded. Defaults to 0.02." };

export const TOOLS = [
  {
    name: "shiki_run",
    title: "Run code in a Shikigami sandbox",
    description: "Run a command or a snippet of code in a sealed Shikigami Cloud sandbox (no network access, empty working directory), billed per second in USDG. " +
      "Returns stdout, stderr, exit code, seconds billed, amount paid and refunded, and a signed receipt that is verified before it is returned. " +
      "Give either `code` (run with the worker's interpreter) or `command` (a shell command line).",
    inputSchema: {
      type: "object",
      properties: {
        code: CODE, command: COMMAND,
        worker: { type: "string", enum: ["python", "node", "shell"], description: "Sandbox image. Defaults to python when code is given, shell otherwise." },
        budget: BUDGET, files: FILES_IN, outputs: FILES_OUT,
      },
      additionalProperties: false,
    },
    annotations: { title: "Run code in a Shikigami sandbox", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "shiki_session_open",
    title: "Open a sandbox session",
    description: "Open a sealed sandbox that stays up across several shiki_exec calls, with /work kept between them. Billed per second while open; the node closes idle sessions after a few minutes (shiki_account shows the exact time). Returns the session id.",
    inputSchema: { type: "object", properties: { worker: { type: "string", enum: ["python", "node", "shell"], description: "Sandbox image. Defaults to python." }, budget: BUDGET }, additionalProperties: false },
    annotations: { title: "Open a sandbox session", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "shiki_exec",
    title: "Run in an open session",
    description: "Run code or a command in a session opened with shiki_session_open. Files written to /work stay for the next call. Can upload input files and bring output files back.",
    inputSchema: { type: "object", properties: { session: { type: "string", description: "Session id from shiki_session_open." }, code: CODE, command: COMMAND, files: FILES_IN, outputs: FILES_OUT }, required: ["session"], additionalProperties: false },
    annotations: { title: "Run in an open session", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "shiki_session_close",
    title: "Close a session",
    description: "Close a session: pay the seconds it was open, refund the rest of the budget, and return the signed receipt after verifying it.",
    inputSchema: { type: "object", properties: { session: { type: "string", description: "Session id to close." } }, required: ["session"], additionalProperties: false },
    annotations: { title: "Close a session", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shiki_account",
    title: "Shikigami account and balance",
    description: "Show this machine's Shikigami account id, USDG balance, any free trial, the node's rate and workers, and how to fund the account.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Shikigami account and balance", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "shiki_quote",
    title: "Price a run",
    description: "Price a run of a given number of seconds at the node's per-second rate, before spending anything.",
    inputSchema: { type: "object", properties: { seconds: { type: "integer", minimum: 1, description: "Seconds to price." } }, required: ["seconds"], additionalProperties: false },
    annotations: { title: "Price a run", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "shiki_verify",
    title: "Verify a receipt",
    description: "Check a Shikigami receipt's ed25519 signature over its canonical JSON. Accepts a full session id (0x + 64 hex), a receipt URL, or the receipt JSON itself. Any edited field makes it invalid.",
    inputSchema: { type: "object", properties: { receipt: { type: "string", description: "Session id, receipt URL, or receipt JSON." } }, required: ["receipt"], additionalProperties: false },
    annotations: { title: "Verify a receipt", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "shiki_schedule",
    title: "Schedule an agent",
    description: "Run a shell command on the node on a schedule: every N minutes, optionally only until a given time. Each run is a sealed, metered session with its own signed receipt, paid from this account. The schedule KEEPS RUNNING on the node after this MCP client exits, until it is paused or deleted (shiki_schedule_action) or its end time passes. It stops for the day at the daily cap and resumes at 00:00 UTC; the daily cap may not exceed this server's --max-daily setting. Use the files the command needs inline (e.g. python3 -c '...'); the sandbox has no network.",
    inputSchema: { type: "object", properties: {
      command: { type: "string", description: "Shell command run each time, from /work." },
      worker: { type: "string", enum: ["shell", "python", "node"], description: "Defaults to shell." },
      name: { type: "string", description: "Short label, e.g. price-watch." },
      every_minutes: { type: "integer", minimum: 1, maximum: 1440, description: "Minutes between runs. Defaults to 10." },
      until: { type: "string", description: "Optional ISO time to stop, within 7 days, e.g. 2026-12-03T06:00:00Z." },
      budget: { type: "string", description: "USDG most one run may use. Defaults to 0.004 (10 s)." },
      daily_cap: { type: "string", description: "USDG the schedule may spend per day, every day until it is stopped. Defaults to (and may not exceed) this server's --max-daily." } },
      required: ["command"], additionalProperties: false },
    annotations: { title: "Schedule an agent", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "shiki_schedules",
    title: "Scheduled agents",
    description: "List this account's schedules with state, runs and spend today, next run, and the last receipt URL.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Scheduled agents", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "shiki_schedule_action",
    title: "Pause, resume or delete a schedule",
    description: "Pause, resume or delete one schedule by id.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Schedule id (0x + 32 hex)." }, action: { type: "string", enum: ["pause", "resume", "delete"] } }, required: ["id", "action"], additionalProperties: false },
    annotations: { title: "Change a schedule", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "shiki_receipts",
    title: "Recent receipts",
    description: "List the most recent receipts saved on this machine, newest first.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to list. Defaults to 10." } }, additionalProperties: false },
    annotations: { title: "Recent receipts", readOnlyHint: true, openWorldHint: false },
  },
];

/** Tool implementations, separate from the transport so they can be tested directly. */
export function tools({ url = process.env.SHIKI_CLOUD || DEFAULT_CLOUD, dir, maxBudget = process.env.SHIKI_MAX_BUDGET || "0.10", maxDaily = process.env.SHIKI_MAX_DAILY || maxBudget,
  cwd = process.cwd(), allowPaths = (process.env.SHIKI_MCP_ALLOW_PATHS || "").split(",").filter(Boolean), allowDotfiles = process.env.SHIKI_MCP_ALLOW_DOTFILES === "1" } = {}) {
  const c = client(url, dir ? { dir } : undefined);
  const cap = toMicro(maxBudget), dailyMax = toMicro(String(maxDaily));
  const realOr = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const roots = [cwd, ...allowPaths].map(realOr), secret = realOr(dir || home());
  const inside = (p, root) => { const r = relative(root, p); return r === "" || (!r.startsWith("..") && !isAbsolute(r)) ? r : null; };
  // local_path: resolved through symlinks, then it must sit inside an allowed root, outside SHIKI_HOME, and not be a dotfile
  const localFile = (given) => {
    const raw = String(given).replace(/^~(?=[\\/]|$)/, process.env.HOME || process.env.USERPROFILE || "");
    let real;
    try { real = realpathSync(resolve(cwd, raw)); } catch { throw new Error(`${given} does not exist.`); }
    if (inside(real, secret) != null) throw new Error(`${given} is inside SHIKI_HOME (${secret}), which holds this machine's account key; it is never uploaded.`);
    const rel = roots.map((r) => inside(real, r)).find((r) => r != null);
    if (rel == null) throw new Error(`${given} is outside the directory this server runs in (${roots[0]}). Start it with --allow-path <dir> to allow another directory.`);
    if (!allowDotfiles && rel.split(sep).some((seg) => seg.startsWith("."))) throw new Error(`${given} is a dotfile or inside a dot directory (e.g. .env, .ssh, .git); start the server with --allow-dotfiles to allow it.`);
    if (!statSync(real).isFile()) throw new Error(`${given} is not a regular file.`);
    return real;
  };
  const ok = (text, data) => ({ content: [{ type: "text", text }], structuredContent: data, isError: false });
  const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

  const open = new Map(); // session id -> { s, worker }
  const fileDir = (id) => join(dir || home(), "files", id);

  function budgetOf(budget = "0.02") {
    let b;
    try { b = toMicro(String(budget)); } catch { throw new Error(`Budget "${budget}" is not an amount. Use a decimal string such as "0.02".`); }
    if (b <= 0n) throw new Error("Budget must be above zero.");
    if (b > cap) throw new Error(`Budget ${budget} USDG is above this server's per-run cap of ${fromMicro(cap, 6)} USDG. Ask the user to raise --max-budget, or use a smaller budget.`);
    return fromMicro(b, 6);
  }
  const safePath = (p) => {
    const x = String(p || "").replace(/^\/work\//, "").replace(/^\.\//, "");
    if (!x || x.startsWith("/") || x.split("/").some((seg) => seg === ".." || seg === "") || /[\0\n]/.test(x)) throw new Error(`"${p}" must be a relative path inside /work, without .. segments.`);
    return x;
  };
  async function openSession(worker, budget) {
    try { return await c.open({ worker, budget: budgetOf(budget), source: "mcp" }); }
    catch (e) {
      if (e.status === 402) throw new Error(`Not enough balance on ${c.url} for a ${budget} USDG budget. Account ${c.account}. Call shiki_account to see the balance and how to fund it.`);
      if (e.status === 429 || e.status === 409) throw new Error(`The node refused a new session: ${e.message}. Close any open session first (shiki_session_close).`);
      throw new Error(e.message);
    }
  }
  async function upload(s, files = []) {
    const items = files.map((f) => {
      const path = safePath(f.path);
      let buf;
      if (f.local_path != null) {
        const lp = localFile(f.local_path);
        if (statSync(lp).size > UP_LIMIT) throw new Error(`${f.local_path} is larger than ${UP_LIMIT / 1024} KB.`);
        buf = readFileSync(lp);
      } else if (f.content != null) buf = Buffer.from(String(f.content));
      else throw new Error(`File ${f.path} needs content or local_path.`);
      return { path, buf };
    });
    const total = items.reduce((n, x) => n + x.buf.length, 0);
    if (total > UP_LIMIT) throw new Error(`Input files total ${Math.ceil(total / 1024)} KB, above the ${UP_LIMIT / 1024} KB limit per call.`);
    for (const { path, buf } of items) {
      const q = shq(path);
      const first = await s.exec(`mkdir -p "$(dirname ${q})" && : > ${q}`);
      if (first.code !== 0) throw new Error(`Could not create ${path}: ${first.stderr.trim()}`);
      for (let i = 0; i < buf.length; i += CHUNK) {
        const r = await s.exec(`printf %s '${buf.subarray(i, i + CHUNK).toString("base64")}' | base64 -d >> ${q}`);
        if (r.code !== 0) throw new Error(`Upload of ${path} failed: ${r.stderr.trim()}`);
      }
    }
    return items.map((x) => ({ path: x.path, bytes: x.buf.length }));
  }
  async function download(s, id, outputs = []) {
    const out = [];
    for (const p of outputs) {
      const path = safePath(p), q = shq(path);
      const size = await s.exec(`[ -f ${q} ] && wc -c < ${q}`);
      if (size.code !== 0) { out.push({ path, error: "not found" }); continue; }
      const n = Number(size.stdout.trim());
      if (n > DOWN_LIMIT) { out.push({ path, bytes: n, error: `larger than ${DOWN_LIMIT / 1024 / 1024} MB, not downloaded` }); continue; }
      const r = await s.exec(`base64 < ${q}`);
      if (r.code !== 0) { out.push({ path, error: r.stderr.trim() || "could not read" }); continue; }
      const buf = Buffer.from(r.stdout.replace(/\s+/g, ""), "base64");
      const local = join(fileDir(id), path);
      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, buf);
      const text = buf.length <= INLINE_TEXT && !buf.includes(0) && Buffer.from(buf.toString("utf8")).equals(buf) ? buf.toString("utf8") : null;
      out.push({ path, bytes: buf.length, saved_to: local, ...(text != null ? { content: text } : {}) });
    }
    return out;
  }
  async function execIn(s, worker, { code, command, files, outputs }) {
    if (!code && !command) throw new Error("Give `code` or `command`.");
    if (code && command) throw new Error("Give `code` or `command`, not both.");
    const uploaded = files?.length ? await upload(s, files) : [];
    let cmd = command;
    if (code) {
      const run = { python: "python3", node: "node", shell: "sh" }[worker];
      if (code.length > 6000) { await upload(s, [{ path: `.shikigami/main.${{ python: "py", node: "js", shell: "sh" }[worker]}`, content: code }]); cmd = `${run} .shikigami/main.${{ python: "py", node: "js", shell: "sh" }[worker]}`; }
      else cmd = `${{ python: "python3 -c", node: "node -e", shell: "sh -c" }[worker]} ${shq(code)}`;
    }
    const res = await s.exec(cmd);
    const files_out = outputs?.length ? await download(s, s.id, outputs) : [];
    return { exit_code: res.code ?? null, signal: res.signal ?? null, closed: !!res.closed, stdout: cut(res.stdout ?? ""), stderr: cut(res.stderr ?? ""), uploaded, files: files_out };
  }
  const outText = (d) => [
    d.uploaded?.length ? `uploaded ${d.uploaded.map((f) => `${f.path} (${f.bytes} B)`).join(", ")}` : null,
    d.stdout && `--- stdout\n${d.stdout}`, d.stderr && `--- stderr\n${d.stderr}`,
    ...(d.files || []).map((f) => f.error ? `--- file ${f.path}: ${f.error}` : `--- file ${f.path} (${f.bytes} B) saved to ${f.saved_to}${f.content != null ? `\n${cut(f.content)}` : ""}`),
  ].filter(Boolean).join("\n");
  const receiptData = (r) => ({ status: r.status, seconds: r.seconds, rate: amt(r.rate), paid: amt(r.paid), refund: amt(r.refund), currency: "USDG",
    session: r.session, node: r.node.id, receipt_url: `${c.url}/v1/receipts/${r.session}`, scan_url: scanUrl(c.url, r.session), receipt_file: r.file, receipt_verified: true });
  const receiptLine = (d) => `${d.seconds}s billed · paid ${d.paid} USDG · refund ${d.refund} USDG${d.status === "budget_exhausted" ? " · stopped: budget ran out" : ""}\nreceipt ${d.session} (signature verified) ${d.receipt_url}${d.scan_url ? `\nanyone can check it: ${d.scan_url}` : ""}`;

  async function run({ code, command, worker, budget = "0.02", files, outputs } = {}) {
    const w = worker || (code ? "python" : "shell");
    if (!["python", "node", "shell"].includes(w)) return fail(`Unknown worker "${w}". Use python, node or shell.`);
    if (!code && !command) return fail("Give `code` or `command`.");
    if (code && command) return fail("Give `code` or `command`, not both.");
    let s;
    try { s = await openSession(w, budget); } catch (e) { return fail(e.message); }
    let d, error = null;
    try { d = await execIn(s, w, { code, command, files, outputs }); } catch (e) { error = e.message; }
    const r = await s.stop();
    const data = { ...(d || {}), worker: w, ...receiptData(r) };
    const head = `exit ${data.exit_code ?? data.signal ?? "none"} · ${receiptLine(data)}${error ? `\nerror: ${error}` : ""}`;
    const body = d ? outText(d) : "";
    return { ...ok(body ? `${head}\n${body}` : `${head}\n(no output)`, data), isError: !!error || r.status === "budget_exhausted" || (data.exit_code ?? 0) !== 0 };
  }

  async function sessionOpen({ worker = "python", budget = "0.02" } = {}) {
    if (!["python", "node", "shell"].includes(worker)) return fail(`Unknown worker "${worker}". Use python, node or shell.`);
    let s;
    try { s = await openSession(worker, budget); } catch (e) { return fail(e.message); }
    open.set(s.id, { s, worker });
    const data = { session: s.id, worker, image: s.image, budget: amt(s.budget), rate: amt(s.rate), max_seconds: s.maxSeconds, node: s.node };
    return ok(`session ${s.id} open · worker ${worker} · budget ${data.budget} USDG (up to ${s.maxSeconds}s) · billed while open, close it with shiki_session_close`, data);
  }
  async function exec({ session, ...args } = {}) {
    const o = open.get(String(session));
    if (!o) return fail(`No open session ${session} from this server. Open one with shiki_session_open.`);
    try {
      const d = await execIn(o.s, o.worker, args);
      if (d.closed) { open.delete(o.s.id); }
      const text = `exit ${d.exit_code ?? d.signal ?? "none"} · session ${o.s.id}${d.closed ? " · the session was closed by the node (budget or idle)" : ""}\n${outText(d) || "(no output)"}`;
      return { ...ok(text, { session: o.s.id, ...d }), isError: (d.exit_code ?? 0) !== 0 };
    } catch (e) { return fail(e.message); }
  }
  async function sessionClose({ session } = {}) {
    const o = open.get(String(session));
    if (!o) return fail(`No open session ${session} from this server.`);
    open.delete(o.s.id);
    try { const d = receiptData(await o.s.stop()); return ok(receiptLine(d), d); }
    catch (e) { return fail(`Could not close ${session}: ${e.message}`); }
  }

  async function account() {
    try {
      const [a, n] = await Promise.all([c.balance(), c.node()]);
      const data = { account: a.account, node: n.node.id, url: c.url, balance: a.balance, held: a.held, trial: a.trial ?? null, currency: a.currency || "USDG",
        rate: n.rate, workers: n.workers, idle_seconds: n.idleSeconds ?? null, max_budget_per_run: fromMicro(cap, 6), max_daily_per_schedule: fromMicro(dailyMax, 6), deposit: n.deposit ?? null };
      const lines = [`account ${a.account}`, `balance ${a.balance} USDG${a.held !== "0.000000" ? ` (${a.held} held by open sessions)` : ""}`,
        a.trial ? `free trial of ${a.trial} USDG added to this new account` : null,
        `rate ${n.rate} USDG/s · workers ${n.workers.join(", ")} · cap per run ${fromMicro(cap, 6)} USDG · schedules up to ${fromMicro(dailyMax, 6)} USDG/day`,
        `idle sessions close after ${idleText(n.idleSeconds)}`,
        n.deposit ? `fund: send USDG to vault ${n.deposit.vault} on chain ${n.deposit.chainId} (${n.deposit.method}) for account ${a.account}` : null].filter(Boolean);
      return ok(lines.join("\n"), data);
    } catch (e) { return fail(`Could not reach ${c.url}: ${e.message}`); }
  }

  async function priceIt({ seconds }) {
    const n = Number(seconds);
    if (!Number.isInteger(n) || n < 1) return fail("seconds must be a whole number of at least 1.");
    let rate = DEFAULT_RATE;
    try { rate = (await c.node()).rate; } catch {}
    const cost = quote(n, rate);
    return ok(`${n}s at ${rate} USDG/s = ${cost} USDG`, { seconds: n, rate, cost, currency: "USDG" });
  }

  async function verify({ receipt }) {
    const arg = String(receipt || "").trim();
    let r;
    try {
      if (arg.startsWith("{")) r = JSON.parse(arg);
      else {
        const link = /^https?:\/\//.test(arg) ? arg : /^0x[0-9a-f]{64}$/i.test(arg) ? `${c.url}/v1/receipts/${arg.toLowerCase()}` : null;
        if (!link) {
          const local = receipts(dir).find((x) => x.session.startsWith(arg.split(/…|\.\.\./)[0]) && x.session.endsWith(arg.split(/…|\.\.\./)[1] || ""));
          if (!local) return fail("Give a full session id (0x + 64 hex), a receipt URL, or the receipt JSON.");
          r = local;
        } else {
          const res = await fetch(link);
          if (!res.ok) return fail(`${link} answered ${res.status}.`);
          r = await res.json();
        }
      }
    } catch (e) { return fail(`Could not read the receipt: ${e.message}`); }
    if (r && !r.sig && r.receipt) r = r.receipt;
    const { file, ...clean } = r || {};
    const v = verifyReceipt(clean);
    const data = { valid: v.ok, reason: v.ok ? null : v.reason, session: clean.session ?? null, seconds: clean.seconds ?? null, paid: clean.paid ? amt(clean.paid) : null, node: clean.node?.id ?? null };
    return { ...ok(v.ok ? `valid · session ${clean.session} · ${clean.seconds}s · paid ${clean.paid} · signed by node ${clean.node?.id}` : `invalid · ${v.reason}`, data), isError: false };
  }

  function list({ limit = 10 } = {}) {
    const rs = receipts(dir).slice(-Math.min(100, Math.max(1, Number(limit) || 10))).reverse();
    const rows = rs.map((r) => ({ session: r.session, closed: r.closed, seconds: r.seconds, paid: amt(r.paid), worker: r.worker, status: r.status, mode: r.mode ?? null }));
    return ok(rows.length ? rows.map((r) => `${r.closed.slice(0, 19).replace("T", " ")}  ${r.session}  ${r.seconds}s  ${r.paid}  ${r.worker}  ${r.status}`).join("\n") : "No receipts on this machine yet.", { receipts: rows });
  }

  const closeAll = () => Promise.allSettled([...open.values()].map((o) => o.s.stop()));
  async function schedule({ command, worker = "shell", name, every_minutes = 10, until, budget = "0.004", daily_cap }) {
    try {
      const b = budgetOf(budget);
      let d;
      try { d = toMicro(String(daily_cap ?? fromMicro(dailyMax, 6))); } catch { throw new Error(`daily_cap "${daily_cap}" is not an amount.`); }
      if (d > dailyMax) throw new Error(`daily_cap ${daily_cap} USDG is above this server's cap of ${fromMicro(dailyMax, 6)} USDG per schedule per day (schedules keep running after this client exits). Ask the user to raise --max-daily, or use a smaller daily_cap.`);
      if (d < toMicro(b)) throw new Error(`daily_cap must be at least the budget per run (${b} USDG).`);
      daily_cap = fromMicro(d, 6);
      const x = await c.schedule({ cmd: String(command), worker, name, every: every_minutes, until, budget: b, cap: String(daily_cap) });
      return ok(`Scheduled "${x.name}" (${x.id}): ${x.worker}, every ${x.every} min${x.until ? " until " + x.until : ""}, ${x.budget} USDG per run, cap ${x.cap} USDG per day. First run within a few seconds. It keeps running on the node after this client exits; stop it with shiki_schedule_action.`, x);
    } catch (e) { return fail(e.message); }
  }
  async function schedules() {
    try { const { schedules: l } = await c.schedules(); return ok(l.length ? l.map((x) => `${x.name} ${x.id} · ${x.state}${x.why ? " (" + x.why + ")" : ""} · every ${x.every} min · today ${x.today.runs} runs ${x.today.spent} USDG · next ${x.next || "-"}`).join("\n") : "No schedules.", { schedules: l }); }
    catch (e) { return fail(e.message); }
  }
  async function scheduleAction({ id, action }) {
    try { const x = await c.scheduleAction(String(id), String(action)); return ok(x.deleted ? `Deleted ${id}.` : `${x.name} is now ${x.state}.`, x); }
    catch (e) { return fail(e.message); }
  }
  let nodeInfo = null;
  const node = () => (nodeInfo ??= c.node().catch(() => { nodeInfo = null; return null; }));
  return { url: c.url, account: c.account, closeAll, node, call: { shiki_schedule: schedule, shiki_schedules: schedules, shiki_schedule_action: scheduleAction, shiki_run: run, shiki_session_open: sessionOpen, shiki_exec: exec, shiki_session_close: sessionClose, shiki_account: account, shiki_quote: priceIt, shiki_verify: verify, shiki_receipts: list } };
}

/** Serves the tools over stdio until stdin closes. */
export function serve(opts = {}, { input = process.stdin, output = process.stdout } = {}) {
  const t = tools(opts);
  const send = (m) => output.write(JSON.stringify(m) + "\n");
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const error = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
  const rl = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return error(null, -32700, "parse error"); }
    const { id, method, params = {} } = m;
    if (id === undefined) return; // notifications (initialized, cancelled) need no answer
    if (method === "initialize") {
      const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
      // the idle timeout in the instructions is the node's real one when it answers quickly
      const info = Promise.race([t.node(), new Promise((r) => setTimeout(r, 1500, null).unref?.())]);
      info.then((n) => reply(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "shikigami", title: "Shikigami", version: pkg.version }, instructions: instructions(n?.idleSeconds) }));
      return;
    }
    if (method === "ping") return reply(id, {});
    if (method === "tools/list") return reply(id, { tools: TOOLS });
    if (method === "tools/call") {
      const fn = t.call[params.name];
      if (!fn) return error(id, -32602, `unknown tool: ${params.name}`);
      const p = Promise.resolve().then(() => fn(params.arguments || {}))
        .then((r) => reply(id, r), (e) => reply(id, { content: [{ type: "text", text: `shikigami: ${e.message}` }], isError: true }))
        .finally(() => pending.delete(p));
      pending.add(p);
      return;
    }
    error(id, -32601, `method not found: ${method}`);
  });
  // when the client goes away, open sessions are closed so their unused budget is refunded
  return new Promise((done) => rl.on("close", () => Promise.allSettled([...pending]).then(() => t.closeAll()).then(() => done())));
}
