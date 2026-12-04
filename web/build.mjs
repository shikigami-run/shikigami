// Builds web/index.html from the SHIKIGAMI design (shikigami.template.html) with the live engine wired in.
// The template's markup, CSS and animation code (intro, shoji, WebGL chrome, kami interludes, night parade, summoning scroll,
// living logo, sound, cursor) are kept as they are. Every demo piece (hardcoded CONFIG, browser-key signer, fake receipts,
// Worker playground, preview console, slider-only burns, fake holder check, CONFIG ledger, "connect at launch" toast) is
// replaced by the matching section of web/live.part.js, which talks to the real node (/v1), the site (/api) and the vault.
// Every patch is an exact string that must exist once, so a changed template fails the build instead of shipping a demo.
//   node web/build.mjs
// Launch switches (default off), rebuild once the public thing exists:
//   SHIKI_GITHUB_LIVE=1  the repository is public (GITHUB_URL on the site server): navbar icon, ledger and footer links
//   SHIKI_NPM_LIVE=1     `shikigami-cli` is on npm: copy buttons for npx, npm links
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const GH_LIVE = (env.SHIKI_GITHUB_LIVE ?? env.SHIKI_GITHUB_LIVE) === "1", NPM_LIVE = (env.SHIKI_NPM_LIVE ?? env.SHIKI_NPM_LIVE) === "1";
const here = dirname(fileURLToPath(import.meta.url));
let html = readFileSync(join(here, "shikigami.template.html"), "utf8");
const live = readFileSync(join(here, "live.part.js"), "utf8");

// live.part.js sections: /*@name*/ … up to the next marker
const part = {};
for (const m of live.matchAll(/\/\*@(\w+)\*\/\n([\s\S]*?)(?=\/\*@\w+\*\/\n|$)/g)) part[m[1]] = m[2].trimEnd() + "\n";
const P = (k) => { if (!part[k]) throw new Error("live.part.js has no section " + k); return part[k]; };

const count = (s, x) => s.split(x).length - 1;
// replace an exact string that must occur exactly `n` times (default once)
const must = (s, from, to, n = 1) => { const c = count(s, from); if (c !== n) throw new Error(`patch (${c}× instead of ${n}×): ${from.slice(0, 70)}`); return s.split(from).join(to); };
// replace everything from `from` (inclusive) up to `to` (exclusive); both must occur exactly once
const span = (s, from, to, by) => { if (count(s, from) !== 1 || count(s, to) !== 1) throw new Error("span: " + from.slice(0, 50) + " … " + to.slice(0, 50));
  const i = s.indexOf(from), j = s.indexOf(to); if (j < i) throw new Error("span order: " + from.slice(0, 50)); return s.slice(0, i) + by + s.slice(j); };

// ---------- the main script ----------
const OPEN = "<script>\n{\n/* ===== CONFIG: edit these to rebrand ===== */";
const a = html.indexOf(OPEN), b = html.indexOf("</script>", a);
if (a < 0 || count(html, OPEN) !== 1 || b < 0) throw new Error("template main script not found");
let js = html.slice(a + "<script>\n".length, b);

js = must(js, "{\n/* ===== CONFIG: edit these to rebrand ===== */", `{\nconst NPM_LIVE=${NPM_LIVE},GH_LIVE=${GH_LIVE};\n/* ===== CONFIG: edit these to rebrand ===== */`);
js = span(js, "/* ===== CONFIG: edit these to rebrand ===== */", "\nconst $=(s,r=document)", P("config"));
js = must(js, "$$('[data-link]').forEach(a=>{const u=CONFIG.links[a.dataset.link];if(u){a.href=u;if(/^https?:/.test(u)){a.target='_blank';a.rel='noopener'}}});\n", P("links"));
js = must(js, "$$('[data-copy-pkg]').forEach(b=>b.addEventListener('click',()=>copyText('npx '+CONFIG.pkg,b)));\n", P("copy"));
js = span(js, "/* signer: real ed25519 in the browser, ECDSA fallback */", "/* ===== router + shoji ===== */", P("core") + "\n");
js = must(js, "$('#connect').addEventListener('click',()=>toast('Wallet connect is wired up at launch. Preview mode for now.'));\n", P("connect"));
js = span(js, "/* hero receipt ticker */", "/* life of a run */", P("ticker") + P("paper") + "\n");
// life of a run: the paper receipt shows the latest real run (seconds and paid from it, filled by the paper section)
js = must(js, "v+=.137;if(v>=6.42){v=6.42;clearInterval(secT)}", "v+=Math.max(.02,PAPER.sec/45);if(v>=PAPER.sec){v=PAPER.sec;clearInterval(secT)}");
js = must(js, "ps.textContent=i>1?'6.420':'0.000';", "ps.textContent=i>1?PAPER.sec.toFixed(3):'0.000';");
js = must(js, "(i>=3?(7*CONFIG.rate).toFixed(6):'0.000000')", "(i>=3?PAPER.paid:'0.000000')");
// console preview on Home: live node numbers instead of a mock-up
js = span(js, "/* console preview */", "/* estimator */", P("preview"));
// life of a run: an illustration, priced with the live cap and split; billing is per started second while the box is open
js = must(js, "p:'The meter only moves while your code executes. Holder free seconds are spent before the vault.',l:['Per started second','Idle time is free','Unused budget refunded']",
  "p:'The meter runs while the sandbox is open, per started second, and the box closes as soon as the run ends. Holder free seconds are spent before the vault.',l:['Per started second','Closed when the run ends','Unused budget refunded']");
js = must(js, "l:['Capped at 5 USDG per account per day','Refund anytime, 10 min delay']", "l:['Capped at '+fmt(CONFIG.cap,CONFIG.cap%1?2:0)+' USDG per account per day','Refund anytime, 10 min delay']");
js = must(js, "p:'Each fee splits 30% to the treasury and 70% to a buyback. Everything bought is burned in public.',l:['30% treasury','70% buyback and burn','Every burn listed on Burns']",
  "p:'Each fee splits '+TP+'% to the treasury and '+BP+'% to a buyback. Everything bought is burned in public.',l:[TP+'% treasury',BP+'% buyback and burn','Every burn listed on Burns']");
js = must(js, "['弐','Meter','秒','Billed per second of actual execution. Idle time costs nothing.']", "['弐','Meter','秒','Billed per started second while the box is open, free seconds first. Unused budget is refunded.']");
js = must(js, "and splits fees 30% treasury, 70% buyback and burn.'", "and splits fees '+TP+'% treasury, '+BP+'% buyback and burn.'");
// estimator: the live rate and cap
js = must(js, "{const tierBox=$('#eTier');let tier=0;", "{$('#eRate').value=Math.max(1,Math.min(40,Math.round(CONFIG.rate*10000)));const tierBox=$('#eTier');let tier=0;");
js = must(js, "' USDG. The schedule pauses at the 5 USDG daily cap, after about '", "' USDG. The schedule pauses at the '+fmt(CONFIG.cap,2)+' USDG daily cap, after about '");
js = span(js, "/* holders */", "/* access terminal */", P("holders") + "\n");
js = must(js, "['g','✓ signature valid · node '+NODE]", "['g','✓ signature valid · signed by this node']");
js = must(js, "['Billing unit','Minutes or reserved instances','Seconds of actual execution']", "['Billing unit','Minutes or reserved instances','Started seconds while the sandbox is open']");
js = must(js, "['Fees','Revenue','30% treasury, 70% buyback and burn']", "['Fees','Revenue',TP+'% treasury, '+BP+'% buyback and burn']");
js = span(js, "{const rows=[['Vault contract · verified'", "$('#faq').innerHTML=", P("ledger"));
js = must(js, "The node can only charge metered usage, capped at 5 USDG per account per day.", "The node can only charge metered usage, capped at '+fmt(CONFIG.cap,CONFIG.cap%1?2:0)+' USDG per account per day.");
js = must(js, "'Each settlement splits 30% to the treasury and 70% to the buyback wallet", "'Each settlement splits '+TP+'% to the treasury and '+BP+'% to the buyback wallet");
js = span(js, "/* ===== PLAY: real sealed worker ===== */", "/* ===== SCAN ===== */", P("play") + "\n");
js = span(js, "/* ===== SCAN ===== */", "/* ===== CONSOLE ===== */", P("scan") + "\n");
js = span(js, "/* ===== CONSOLE ===== */", "/* ===== BURNS ===== */", P("console") + "\n");
js = span(js, "/* ===== BURNS ===== */", "/* ===== DOCS toc ===== */", P("burns") + "\n");
js = must(js, "function onPage(p){if(p==='console')window.__consoleOpen();if(p==='scan')window.__scanOpen()}", "function onPage(p){const f=H[p];if(f)Promise.resolve().then(f).catch(()=>{})}");
js = must(js, "Signer.init();\ngo(pageOf(),true);", P("boot") + "go(pageOf(),true);");
for (const gone of ["makeReceipt", "Signer", "STATE.", "__consoleOpen", "__scanOpen", "CONFIG.vault,", "node-tyo-01"]) if (js.includes(gone)) throw new Error("demo code left in the script: " + gone);
html = html.slice(0, a) + "<script>\n" + js + html.slice(b);

// ---------- the page: real wording, no placeholder handle, nothing claimed before it is true ----------
const T = [
  // head: config from the server, lenis served from this origin (the page CSP allows no third-party scripts)
  ['<meta charset="utf-8">\n', '<meta charset="utf-8">\n<script>window.SHIKI_CFG=/*__CFG__*/null;</script>\n'],
  ['<script src="https://cdn.jsdelivr.net/npm/lenis@1.1.13/dist/lenis.min.js"></script>', '<script src="/sg/lenis.min.js"></script>'],
  // hero (site/server.mjs switches these once the vault is live)
  ['<span class="badge"><i class="pulse"></i>Live on Robinhood Chain · settled in USDG</span>', '<span class="badge"><i class="pulse"></i><span id="hpill-t">Vault opens at launch · trial runs live now</span></span>'],
  ["Try it free without a wallet. Paid runs draw from a USDG vault that no owner can withdraw from, and you can refund it whenever you like.",
   'Try it free without a wallet. <span id="hero-vault">From launch, paid runs</span> draw from a USDG vault with no owner withdraw path: the node can only charge metered usage (at most <span data-cap>5</span> USDG per account per day), and you can refund your unused balance any time (10 min delay).'],
  ['<header>Latest receipt <span id="rcAlg">signing…</span></header>', '<header>Latest receipt <span id="rcAlg">loading…</span></header>'],
  ["<strong>1 s</strong><p>Billing unit. You pay only for seconds your code actually runs.</p>", "<strong>1 s</strong><p>Billing unit. You pay per started second while your sandbox is open, and unused budget comes back.</p>"],
  ["<strong>0</strong><p>Owner withdraw paths in the vault contract. Node charges are capped per account per day.</p>", '<strong>0</strong><p id="spec-vault">Owner withdraw paths in the vault code, which deploys at launch. Node charges are capped per account per day.</p>'],
  ['<div class="f" data-s="0"><span>session</span><b>ses_7k2m9qa4</b></div>', '<div class="f" data-s="0"><span>session</span><b id="pSes">loading…</b></div>'],
  ['<h4>Receipt <span>example · 10 s budget</span></h4>', '<h4>Receipt <span id="pHead">latest real run · loading…</span></h4>'],
  ['<b>net:none · mem:512M · ro:/</b>', '<b id="pBox">net:none · ro:/</b>'],
  ['<span>budget</span><b>10 s</b>', '<span>budget</span><b id="pBud">—</b>'],
  ['<span>sha256</span><b>9f3c…e21a</b>', '<span>sha256</span><b id="pSha">—</b>'],
  ['<span>output</span><b>4b07…19cd</b>', '<span>output</span><b id="pOut">—</b>'],
  ['<b>ed25519:7aa1…f03b</b>', '<b id="pSig">—</b>'],
  ['<span>settle_tx</span><b>0x51e0…88c2</b>', '<span>settlement</span><b id="pSet">—</b>'],
  ["<b>30% treasury · 70% burn</b>", "<b><span data-tp>30</span>% treasury · <span data-bp>70</span>% burn</b>"],
  ['<div class="ln"><span>Node may settle</span><b>Up to 5 USDG / day</b></div>', '<div class="ln"><span>Node may settle</span><b>Up to <span data-cap>5</span> USDG / day</b></div>', 2],
  // console preview: an illustration, said plainly
  ["<span>shikigami / console</span>", "<span>shikigami / console · live node</span>"],
  ['<p class="note">Sample data for the preview.</p>', '<p class="note">Live numbers from the node (<a href="/v1/stats">/v1/stats</a>), receipts checked in your browser. Your own balance, schedules and receipts are on the <a href="#console">Console</a> page.</p>'],
  ['<div><span>Daily cap</span><b>5.00 USDG</b></div>', '<div><span>Daily cap</span><b><span data-cap2>5.00</span> USDG</b></div>'],
  ['<p class="note">Rate and tiers are example values until the live node publishes them.</p>', '<p class="note">Rate from the live node; tiers and the daily cap from the site’s live config.</p>'],
  ['<p class="note">Tier sizes are examples until launch.</p>', '<p class="note">Tiers as published by the site (<a href="/api/holder">/api/holder</a>). Balances are read on Robinhood Chain.</p>'],
  ['<button class="btn" type="button" id="wDemo">Try a sample</button>', '<button class="btn" type="button" id="wDemo">Use my wallet</button>'],
  ['<div class="ways" role="tablist" id="ways"></div>', '<div class="ways" role="tablist" id="ways"></div>\n        <p class="note" style="margin-top:18px">Example sessions, typed out for illustration. ' + (NPM_LIVE ? 'The CLI and the MCP server are in the <code>shikigami-cli</code> package on npm.' : 'The Playground runs for real today; the CLI and the MCP server ship in the <code>shikigami-cli</code> package at launch.') + '</p>'],
  // play
  ["This runs your script for real inside a browser worker: no network, a hard time budget, and a signed receipt at the end. Trial seconds, no wallet.",
   "This runs your script for real on the SHIKIGAMI node, in a sealed sandbox with no network and a hard time budget. The node signs a receipt at the end. Free trial seconds, no wallet."],
  ['<h3 class="mono" style="font-size:16px">agent.mjs</h3>', '<h3 class="mono" style="font-size:16px">agent.mjs · node</h3>'],
  ['<input type="range" id="budget" min="1" max="30" value="5">', '<input type="range" id="budget" min="2" max="30" value="5">'],
  ['Trial seconds left <b class="mono" id="trial" style="color:var(--ink)">120</b>', 'Free seconds left <b class="mono" id="trial" style="color:var(--ink)">—</b>'],
  // scan
  [`placeholder='{ "session": "ses_…", … "signature": "…" }'`, `placeholder='{ "session": "0x…", … "sig": "…" }  or a session id (0x + 64 hex)'`],
  ['<p id="vBody">Load the latest receipt from the Playground, or paste one.</p>', '<p id="vBody">Load the latest receipt from the node, or paste one.</p>'],
  ['<p class="note">Offline check from the CLI. In this preview, receipts are signed by a key made in your browser.</p>',
   '<p class="note">Checked in your browser (WebCrypto) against the key in the receipt, and compared with this node’s key from <a href="/v1/node">/v1/node</a>. Offline check from the CLI' + (NPM_LIVE ? '' : ', available at launch') + '.</p>'],
  // console
  ['<p class="lede">Preview mode: nothing here sends a transaction. Connect a wallet in production to read live balances.</p>', '<p class="lede" id="cWho">Your account is an ed25519 key kept in this browser. Connect a wallet to deposit, refund or link holder seconds.</p>'],
  ['<p class="note" id="cMsg">Preview balances only.</p>', '<p class="note" id="cMsg" aria-live="polite"></p>'],
  ['<div class="tile"><small>Linked wallet</small><b>—</b></div><div class="tile"><small>Free today</small><b>—</b></div></div>',
   '<div class="tile"><small>Linked wallet</small><b id="cLinked">—</b></div><div class="tile"><small>Free seconds now</small><b id="cFree">—</b></div></div>\n        <div class="row-c" style="margin-top:12px"><button class="btn" type="button" id="hGo">Link this wallet</button></div><p class="note" id="hMsg" aria-live="polite">One free signature, no transaction.</p>'],
  ['<div style="flex:0 1 120px"><label class="lbl" for="sCap">', '<div style="flex:0 1 130px" id="sUntilW" hidden><label class="lbl" for="sUntil">Until (UTC)</label><input class="inp" id="sUntil" type="time" value="21:00"></div>\n        <div style="flex:0 1 120px"><label class="lbl" for="sCap">'],
  ['<button class="btn shu" type="submit">Add schedule</button>\n      </form>', '<button class="btn shu" type="submit">Add schedule</button>\n      </form>\n      <p class="note" id="sMsg" aria-live="polite"></p>'],
  ['<th class="n">Cap</th><th>Status</th><th></th></tr></thead><tbody id="sBody">', '<th class="n">Today / cap</th><th>Status</th><th></th></tr></thead><tbody id="sBody">'],
  ['<h3>Receipts</h3><p class="sub2">Every run you make in the Playground lands here.</p>', '<h3>Receipts</h3><p class="sub2">Every run of this account (Playground and schedules) lands here. Click a session to verify it on Scan.</p>'],
  // burns
  ["<p class=\"lede\">Each settlement splits 30% to the treasury and 70% to a buyback wallet", "<p class=\"lede\">Each settlement splits <span data-tp>30</span>% to the treasury and <span data-bp>70</span>% to a buyback wallet"],
  ['<strong>—</strong><p>Total <span data-ticker>$SHIKI</span> burned</p>', '<strong id="bTot">—</strong><p>Total <span data-ticker>$SHIKI</span> burned</p>'],
  ['<strong>—</strong><p>Fees to buyback, USDG</p>', '<strong id="bBuy">—</strong><p>Fees to buyback, USDG</p>'],
  ['<strong>—</strong><p>Fees to treasury, USDG</p>', '<strong id="bTr">—</strong><p>Fees to treasury, USDG</p>'],
  ['<strong>30 / 70</strong>', '<strong><span data-tp>30</span> / <span data-bp>70</span></strong>'],
  ['<i class="a" style="width:30%"></i><i class="b" style="width:70%"></i>', '<i class="a" id="fSa" style="width:30%"></i><i class="b" id="fSb" style="width:70%"></i>'],
  ['<tbody><tr><td colspan="6"><div class="empty"><span class="kj">焼</span>No burns yet. The first settlement after launch appears here.</div></td></tr></tbody>', '<tbody id="bBody"><tr><td colspan="6"><div class="empty"><span class="kj">焼</span>Reading the burn log…</div></td></tr></tbody>'],
  // docs
  ['<div class="code"><pre>npx <span data-pkg>shikigami</span> run --cloud -- echo hello</pre></div>', '<div class="code"><pre>npx <span data-pkg>shikigami-cli</span> run --cloud -- echo hello</pre></div>' + (NPM_LIVE ? '' : '\n          <p class="note">The <code>shikigami-cli</code> package goes on npm at launch.</p>')],
  ["<p>Accounts are ed25519 keys kept in your browser. Back one up with <code>whoami</code> from the CLI.</p>", "<p>Accounts are ed25519 keys: the site keeps yours in this browser, the CLI keeps its own on your machine. There is no sign-up and no API key.</p>"],
  ["<p>Fields: session, account, worker, opened, closed, seconds, rate, budget, paid, refund, execs (sha256, code, signal), output hash, node, public key, signature. The signature covers the canonical JSON of every other field, with keys sorted.</p>",
   "<p>Fields: session, account, worker, opened, closed, seconds, rate, budget, paid, refund, status, execs (sha256 of each command, exit code, signal), output (sha256 of all output), node (id and ed25519 public key, spki base64) and <code>sig</code>. The signature (base64) covers the canonical JSON of every other field: keys sorted, no whitespace. Receipts are public at <code>/v1/receipts/&lt;session&gt;</code>.</p>"],
  ['<div class="code"><pre>const { signature, ...body } = receipt;\nconst key = await crypto.subtle.importKey("raw", hex(body.pubkey), { name: "Ed25519" }, false, ["verify"]);\nconst ok = await crypto.subtle.verify({ name: "Ed25519" }, key, hex(signature),\n  new TextEncoder().encode(canonical(body)));</pre></div>',
   '<div class="code"><pre>const { sig, ...body } = receipt;\nconst key = await crypto.subtle.importKey("spki", base64(body.node.pub), { name: "Ed25519" }, false, ["verify"]);\nconst ok = await crypto.subtle.verify({ name: "Ed25519" }, key, base64(sig),\n  new TextEncoder().encode(canonical(body)));</pre></div>'],
  ["<p>30% goes to the treasury to pay for servers. 70% goes to the buyback wallet", "<p><span data-tp>30</span>% goes to the treasury to pay for servers. <span data-bp>70</span>% goes to the buyback wallet"],
  // footer: the X handle comes from the config (or the link says soon)
  ['<a data-link="x" href="#">X <span data-xhandle></span></a>', '<a data-link="x" href="#">X <span data-xhandle></span></a>'],
];
for (const [x, y, n] of T) html = must(html, x, y, n);
// every npx command names the published package
html = html.split('npx <span data-pkg>shikigami</span>').join('npx <span data-pkg>shikigami-cli</span>');
html = must(html, "</style>\n<script>document.documentElement.classList.add('js');", [
  ".soon-l{display:block;color:var(--dim);font-size:14px;padding:4px 0}",
  ".cmd .soon{font-style:normal;font-size:12px;color:var(--dim);margin-left:10px;white-space:nowrap}",
  "#cMsg:empty,#sMsg:empty{display:none}",
  ".lrow code{overflow-wrap:anywhere}",
].join("\n") + "\n</style>\n<script>document.documentElement.classList.add('js');");

const left = html.replace(/<script[\s\S]*?<\/script>/g, "").match(/@shikigami_ai|ses_[a-z0-9]{4,}|Preview mode|preview, not sent|browser worker/g);
if (left) throw new Error("demo text left in the page: " + [...new Set(left)].join(", "));
if (count(html, "/*__CFG__*/null") !== 1) throw new Error("config placeholder must appear once");
writeFileSync(join(here, "index.html"), html);
console.log("built web/index.html", html.length, "bytes", { GH_LIVE, NPM_LIVE });
