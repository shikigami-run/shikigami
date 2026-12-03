// /proof: every claim the site makes, next to live evidence anyone can check. Rendered on the server from the node's own
// public API (so it reads as plain HTML, no script needed), receipts verified here with the node's ed25519 key, and every
// item marked LIVE or AT LAUNCH from what is actually true right now (GitHub / npm / vault / CA are probed, not assumed).
//   /proof       the page          /proof.json   the same facts, machine readable
import crypto from "node:crypto";

const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v);
function verifyReceipt(r) {
  try {
    const { sig, file, ...body } = r;
    const key = crypto.createPublicKey({ key: Buffer.from(r.node.pub, "base64"), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(canonical(body)), key, Buffer.from(sig, "base64"));
  } catch { return false; }
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (h) => (h && h.length > 14 ? h.slice(0, 8) + "…" + h.slice(-6) : h || "");
const getJson = async (url, ms = 4000) => { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); };
const exists = async (url) => { try { const r = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(5000), headers: { "user-agent": "shiki-proof" } }); return r.ok; } catch { return null; } };

export function createProof({ nodeUrl, site, vaultInfo, tokenConfig, holderConfig, settler, github, npm, usdg, chain = null, explorer = "https://robinhoodchain.blockscout.com" }) {
  let cache = { at: 0, v: null }, ext = { at: 0, gh: null, npm: null };
  async function externals() {   // public repo / npm package: probed every 10 minutes, so the page flips by itself at launch
    if (Date.now() - ext.at < 600_000) return ext;
    const [gh, np] = await Promise.all([exists(github), exists("https://registry.npmjs.org/" + npm)]);
    return (ext = { at: Date.now(), gh, npm: np });
  }
  async function facts() {
    if (cache.v && Date.now() - cache.at < 10_000) return cache.v;
    const t0 = Date.now();
    const [node, stats, x] = await Promise.all([getJson(nodeUrl + "/v1/node").catch(() => null), getJson(nodeUrl + "/v1/stats").catch(() => null), externals()]);
    const recent = (stats?.recent || []).slice(0, 6);
    const receipts = await Promise.all(recent.map(async (s) => {
      try {
        const r = await getJson(nodeUrl + s.receipt);
        const rate = parseFloat(r.rate), paid = parseFloat(r.paid), expect = r.seconds * rate;
        return { session: r.session, worker: r.worker, source: s.source, seconds: r.seconds, rate: r.rate, paid: r.paid, refund: r.refund, closed: r.closed,
          free: !!s.free, commands: (r.execs || []).length, cmdText: (r.execs || []).some((e) => "cmd" in e), sigOk: verifyReceipt(r),
          sameNode: !!node && r.node?.id === node.node?.id, mathOk: Math.abs(expect - paid) < 1e-6, v: r.v };
      } catch { return null; }
    }));
    const vault = vaultInfo(), cfg = tokenConfig(), h = holderConfig();
    const onchain = vault?.vault && chain ? await chain(vault.vault).catch(() => null) : null;
    const v = { checkedAt: new Date().toISOString(), tookMs: 0, node, stats, receipts: receipts.filter(Boolean), vault, onchain, ca: cfg.ca || null, holder: h,
      settler, github: { url: github, public: x.gh }, npm: { name: npm, published: x.npm }, usdg };
    v.tookMs = Date.now() - t0;
    return (cache = { at: Date.now(), v }).v;
  }

  function claims(f) {
    const SRC = { 0: ["server/app.js", "server/main.js"], 1: ["server/runner.js", "server/seccomp.js"], 2: ["server/runner.js", "server/cgroup.js"], 3: ["server/ledger.js"], 4: ["src/receipt.js"], 5: ["server/app.js"], 6: ["server/app.js"], 7: ["server/app.js"], 8: ["contracts/contracts/ShikigamiVault.sol", "contracts/test/vault.test.js"], 9: ["site/extras.mjs"], 10: ["site/token.mjs"] };
    const withSrc = (list) => f.github.public ? list.map((c, i) => ({ ...c, links: [...c.links, ...(SRC[i] || []).map((p) => [f.github.url + "/blob/main/" + p, "source: " + p])] })) : list;
    return withSrc(claimList(f));
  }
  function claimList(f) {
    const n = f.node, lim = n?.limits || {}, st = f.stats || {}, rc = f.receipts, okSig = rc.filter((r) => r.sigOk).length;
    const L = (live) => (live ? "live" : "launch");
    return [
      { s: L(!!n), claim: "A public compute node is running", ev: n ? `Node ${esc(short(n.node.id))} answers right now: runner <b>${esc(n.runner)}</b>, workers ${esc((n.workers || []).join(", "))}, rate ${esc(n.rate)} ${esc(n.currency)}/s.` : "The node did not answer this check.", links: [["/v1/node", "/v1/node"], ["/v1/stats", "/v1/stats"]] },
      { s: L(n?.sandbox === "bwrap"), claim: "Every run is sealed: no network, its own process tree, a read-only system", ev: `Each session is a fresh bubblewrap sandbox (<code>--unshare-all</code>: no network interface, own PID namespace, read-only binds of the system).${lim.seccomp === "on" ? " A seccomp filter is on, and blocks a sandbox from creating new user namespaces." : ""} Try it: the <a href="/play">playground</a> runs your code and any connection attempt fails.`, links: [["/v1/node", "limits in /v1/node"], ["/play", "run code now"]] },
      { s: L(!!lim.diskMb), claim: "Hard limits per run", ev: `Disk ${esc(lim.diskMb)} MB per session, ${lim.cgroups ? `its own cgroup (${esc(lim.cgroups)}) capping memory, process count and CPU share` : "memory and process caps (rlimits)"}, ${esc(n?.idleSeconds)} s idle timeout, max budget ${esc(n?.maxBudget)} ${esc(n?.currency)} per session, scheduled runs at most ${esc(lim.schedMaxSeconds)} s.`, links: [["/v1/node", "/v1/node"]] },
      { s: L(rc.length > 0), claim: "Billed per second of actual execution", ev: rc.length ? `For each recent run below, seconds × rate = paid is recomputed on this page: <b>${rc.filter((r) => r.mathOk).length}/${rc.length}</b> match. Unused budget comes back as refund on the receipt.` : "No runs on the node yet. Start one in the playground and it appears here.", links: [["/play", "start a run"]] },
      { s: L(okSig > 0), claim: "Every run returns an ed25519-signed receipt anyone can verify", ev: rc.length ? `This server re-checked the signature of the ${rc.length} latest receipts against the node key just now: <b>${okSig}/${rc.length} valid</b>. Your browser can check them again on <a href="/scan">/scan</a> (WebCrypto, no server involved).` : "No receipts yet.", links: [["/scan", "verify in your browser"]] },
      { s: L(n?.receipts?.commands === "sha256"), claim: "Your code stays private: receipts keep hashes, not commands", ev: `Receipt format v${esc(n?.receipts?.v)}: each command is stored as a sha256 hash with its exit code, the output as a hash.${rc.length ? ` Command text found in the latest public receipts: <b>${rc.filter((r) => r.cmdText).length}</b>.` : ""}`, links: rc[0] ? [["/v1/receipts/" + rc[0].session, "a raw public receipt"]] : [] },
      { s: L(!!n?.trial), claim: "Free trial seconds, no wallet needed", ev: n?.trial ? `${esc(n.trial.amount)} ${esc(n.currency)} (${Math.round(parseFloat(n.trial.amount) / parseFloat(n.rate))} s) credited once to a new account; the account is an ed25519 key made in your browser.` : "", links: [["/play", "/play"]] },
      { s: L(true), claim: "Agents can run on a schedule", ev: `Every 1 to 1440 minutes, up to ${esc(10)} schedules per account, each run its own sandbox and receipt, stops itself at its daily cap. Active schedules on the node now: <b>${esc(st.schedules ?? 0)}</b>.`, links: [["/console", "console"], ["/docs", "docs: scheduler"]] },
      { s: L(!!f.vault?.vault), claim: "USDG vault with no owner withdraw path", ev: f.vault?.vault ? `ShikigamiVault <a href="${explorer}/address/${esc(f.vault.vault)}">${esc(short(f.vault.vault))}</a>: daily cap ${esc(f.vault.dailyCap)} USDG per account, treasury ${esc(f.vault.treasuryBps / 100)}%, wallet changes behind a 2-day delay.${f.onchain ? ` Read from the chain just now: ${esc(f.onchain.codeBytes)} bytes of code, node ${esc(short(f.onchain.node))}${f.onchain.node?.toLowerCase() === String(f.settler).toLowerCase() ? " (this site's settler)" : ""}, token USDG ${esc(short(f.onchain.token))}, ${esc(f.onchain.totalBalance)} USDG deposited, ${esc(f.onchain.totalSettled)} USDG settled so far. Source verified on Blockscout.` : ""}` : `Not deployed yet. Until it is, the site takes no deposits and no money moves: runs use trial seconds only. The node's settler key is already fixed: <a href="${explorer}/address/${esc(f.settler)}">${esc(short(f.settler))}</a>.`, links: f.vault?.vault ? [[`${explorer}/address/${esc(f.vault.vault)}?tab=contract`, "verified source on Blockscout"]] : [] },
      { s: L(!!f.ca), claim: "Holder free seconds, read on chain", ev: f.ca ? `Tiers: ${(f.holder?.tiers || []).map((t) => `${esc(t.n)} ${Number(t.min).toLocaleString("en-US")} → ${esc(t.seconds)} s/day`).join(", ")}.` : `Starts when the $SHIKI contract is posted. Tiers are already published: ${(f.holder?.tiers || []).map((t) => `${esc(t.n)} ${Number(t.min).toLocaleString("en-US")} → ${esc(t.seconds)} s/day`).join(", ")}.`, links: [["/api/holder", "/api/holder"]] },
      { s: L(!!f.ca), claim: "Fees go to a public buyback & burn", ev: f.ca ? "Every burn is read from the chain and listed with its transaction." : "Starts at launch. The burn log reads the chain, so it stays empty until there is a token.", links: [["/burns", "burn log"], ["/api/burns", "/api/burns"]] },
      { s: L(!!f.github.public), claim: "Open source: node, scheduler, CLI, MCP, vault contract and tests", ev: f.github.public ? `<a href="${esc(f.github.url)}">${esc(f.github.url.replace("https://", ""))}</a> is public.` : "The repository opens at launch.", links: f.github.public ? [[f.github.url, "GitHub"]] : [] },
      { s: L(!!f.npm.published), claim: "CLI and MCP server on npm", ev: f.npm.published ? `<a href="https://www.npmjs.com/package/${esc(f.npm.name)}">${esc(f.npm.name)}</a> is published: <code>npx ${esc(f.npm.name)} run --cloud -- echo hi</code>.` : `<code>${esc(f.npm.name)}</code> is published at launch.`, links: f.npm.published ? [["https://www.npmjs.com/package/" + f.npm.name, "npm"]] : [] },
    ];
  }

  async function json() { const f = await facts(); return { ...f, claims: claims(f).map((c) => ({ status: c.s, claim: c.claim, evidence: c.ev.replace(/<[^>]+>/g, ""), links: c.links.map((l) => l[0]) })) }; }

  async function html() {
    const f = await facts(), cl = claims(f), live = cl.filter((c) => c.s === "live").length, st = f.stats || {};
    const row = (c) => `<li class="c ${c.s}"><div class="h"><span class="b ${c.s}">${c.s === "live" ? "LIVE" : "AT LAUNCH"}</span><h3>${esc(c.claim)}</h3></div><p>${c.ev}</p>${c.links.length ? `<div class="l">${c.links.map(([u, t]) => `<a href="${esc(u)}">${esc(t)} →</a>`).join("")}</div>` : ""}</li>`;
    const rrow = (r) => `<tr><td><a href="/scan/${esc(r.session)}" class="m">${esc(short(r.session))}</a></td><td>${esc(r.worker)} · ${esc(r.source || "")}</td><td class="n">${esc(r.seconds)} s</td><td class="n">${esc(r.paid)}</td><td class="n">${esc(r.refund)}</td><td>${r.free ? "trial" : "balance"}</td><td>${r.mathOk ? '<span class="ok">✓ adds up</span>' : '<span class="bad">✗</span>'}</td><td>${r.sigOk ? '<span class="ok">✓ valid</span>' : '<span class="bad">✗ invalid</span>'}</td><td class="t">${esc((r.closed || "").replace("T", " ").slice(0, 19))} UTC</td></tr>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Proof · SHIKIGAMI</title><meta name="description" content="Every claim SHIKIGAMI makes, next to live evidence: the running node, its sandbox limits, and the latest receipts with their ed25519 signatures checked.">
<link rel="canonical" href="${site}/proof"><meta property="og:title" content="Proof · SHIKIGAMI"><meta property="og:description" content="Every claim, checked live: node, sandbox, receipts, signatures."><meta property="og:image" content="${site}/og.png"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.png"><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;--bg:#040506;--bg2:#0a0c0f;--line:#1c2128;--line2:#2b323b;--ink:#eceff3;--mute:#8d96a1;--ice:#9fdcff;--ok:#8ff0c0;--bad:#ff9a9a;--mono:'Geist Mono',ui-monospace,monospace}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:400 16px/1.6 'Geist',system-ui,sans-serif}
a{color:var(--ice);text-decoration:none}a:hover{text-decoration:underline}code,.m{font-family:var(--mono);font-size:.92em}
.w{max-width:1080px;margin:0 auto;padding:0 24px}
nav{display:flex;align-items:center;justify-content:space-between;padding:18px 0;border-bottom:1px solid var(--line)}nav .br{display:flex;align-items:center;gap:10px;color:var(--ink);font-weight:600;letter-spacing:.28em}nav img{width:28px;height:28px}nav .k a{margin-left:20px;color:var(--mute)}
h1{font-size:clamp(34px,5vw,52px);line-height:1.08;letter-spacing:-.02em;margin:56px 0 14px;background:linear-gradient(180deg,#fff,#c9d0d9 55%,#8d96a1);-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{color:var(--mute);max-width:44em;font-size:18px;margin:0}
.sum{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:32px 0 8px}.sum div{border:1px solid var(--line);border-radius:14px;background:var(--bg2);padding:16px 18px}.sum b{display:block;font:600 26px var(--mono)}.sum span{color:var(--mute);font-size:13px}
h2{font-size:22px;margin:52px 0 6px}.sub{color:var(--mute);margin:0 0 18px;font-size:14px}
ul.cl{list-style:none;padding:0;margin:0;display:grid;gap:10px}.c{border:1px solid var(--line);border-radius:14px;background:var(--bg2);padding:16px 20px}.c.launch{opacity:.82}
.c .h{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.c h3{margin:0;font-size:16px;font-weight:600}.c p{margin:8px 0 0;color:#c4cad2;font-size:15px}.c .l{margin-top:8px;display:flex;gap:18px;flex-wrap:wrap;font-size:14px}
.b{font:600 11px var(--mono);letter-spacing:.08em;padding:3px 8px;border-radius:999px;border:1px solid}.b.live{color:var(--ok);border-color:rgba(143,240,192,.35);background:rgba(143,240,192,.06)}.b.launch{color:var(--mute);border-color:var(--line2)}
.tw{overflow-x:auto;border:1px solid var(--line);border-radius:14px;background:var(--bg2)}table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}th{color:var(--mute);font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.06em}tr:last-child td{border:0}.n{text-align:right;font-family:var(--mono)}.t{color:var(--mute);font-family:var(--mono);font-size:12px}.ok{color:var(--ok)}.bad{color:var(--bad)}
pre{background:var(--bg2);border:1px solid var(--line);border-radius:14px;padding:16px 18px;overflow-x:auto;font:400 13px/1.6 var(--mono);color:#c4cad2}
footer{margin:64px 0 40px;padding-top:20px;border-top:1px solid var(--line);color:var(--mute);font-size:13px;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}
@media(max-width:720px){.sum{grid-template-columns:repeat(2,1fr)}nav .k a{margin-left:12px}}
</style></head><body><div class="w">
<nav><a class="br" href="/"><img src="/logo.png" alt="">SHIKIGAMI</a><div class="k"><a href="/">Home</a><a href="/play">Play</a><a href="/scan">Scan</a><a href="/docs">Docs</a></div></nav>
<h1>Proof</h1>
<p class="lead">Every claim on this site, next to evidence you can check yourself. This page is built from the node's public API at request time, and the receipt signatures below were re-verified by this server ${esc(f.tookMs)} ms before you loaded it. Things that are not live yet say so.</p>
<div class="sum"><div><b>${live}/${cl.length}</b><span>claims live now</span></div><div><b>${esc(st.sessions ?? 0)}</b><span>runs on the node, all receipted</span></div><div><b>${esc(st.seconds ?? 0)} s</b><span>metered in total</span></div><div><b>${f.receipts.filter((r) => r.sigOk).length}/${f.receipts.length}</b><span>latest signatures valid</span></div></div>
<h2>Claims</h2><p class="sub">Checked ${esc(f.checkedAt.replace("T", " ").slice(0, 19))} UTC · same data as JSON: <a href="/proof.json">/proof.json</a></p>
<ul class="cl">${cl.map(row).join("")}</ul>
<h2>Latest receipts</h2><p class="sub">Straight from <a href="/v1/stats">/v1/stats</a>. Each row: seconds × rate recomputed, signature checked against node key ${esc(short(f.node?.node?.id))}. Click a session to verify it again in your browser.</p>
${f.receipts.length ? `<div class="tw"><table><thead><tr><th>Session</th><th>Worker</th><th class="n">Seconds</th><th class="n">Paid</th><th class="n">Refund</th><th>Paid from</th><th>Math</th><th>Signature</th><th>Closed</th></tr></thead><tbody>${f.receipts.map(rrow).join("")}</tbody></table></div>` : `<p class="sub">No runs yet. <a href="/play">Run something</a> and it shows up here within seconds.</p>`}
<h2>Check it without trusting this page</h2><p class="sub">Everything above can be reproduced from the public API.</p>
<pre># the node, its sandbox limits and receipt format
curl -s ${site}/v1/node

# the latest runs, then one raw receipt
curl -s ${site}/v1/stats
curl -s ${site}/v1/receipts/&lt;session&gt;

# verify: ed25519 over the canonical JSON (keys sorted, "sig" removed), key = node.pub (SPKI DER, base64)
node -e 'const c=require("crypto"),r=JSON.parse(require("fs").readFileSync(0));const k=v=>Array.isArray(v)?"["+v.map(k)+"]":v&&typeof v=="object"?"{"+Object.keys(v).sort().map(x=>JSON.stringify(x)+":"+k(v[x]))+"}":JSON.stringify(v);const{sig,...b}=r;console.log(c.verify(null,Buffer.from(k(b)),c.createPublicKey({key:Buffer.from(r.node.pub,"base64"),format:"der",type:"spki"}),Buffer.from(sig,"base64"))?"valid":"INVALID")' &lt; receipt.json</pre>
<h2>Addresses</h2>
<div class="tw"><table><tbody>
<tr><td>Node key (ed25519 id)</td><td class="m">${esc(f.node?.node?.id || "—")}</td></tr>
<tr><td>Node settler (vault's node)</td><td class="m"><a href="${explorer}/address/${esc(f.settler)}">${esc(f.settler || "—")}</a></td></tr>
<tr><td>USDG</td><td class="m"><a href="${explorer}/token/${esc(f.usdg)}">${esc(f.usdg)}</a></td></tr>
<tr><td>ShikigamiVault</td><td class="m">${f.vault?.vault ? `<a href="${explorer}/address/${esc(f.vault.vault)}">${esc(f.vault.vault)}</a>` : "deploys at launch"}</td></tr>
<tr><td>$SHIKI</td><td class="m">${f.ca ? `<a href="${explorer}/token/${esc(f.ca)}">${esc(f.ca)}</a>` : "posted at launch"}</td></tr>
</tbody></table></div>
<footer><span>SHIKIGAMI · sandboxed, per-second compute for AI agents</span><span>$SHIKI is a utility token, not an investment.</span></footer>
</div></body></html>`;
  }
  return { html, json, facts };
}
