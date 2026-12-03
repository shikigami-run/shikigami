// Renders the 1200x630 social card (og:image / twitter:image) to web/assets/og.png, served by the site at /og.png.
//   PLAYWRIGHT=<path to node_modules/playwright> node web/og-card.mjs
// Needs Playwright with a local Chrome (channel "chrome"). Rebuild the card only when the logo or the tagline changes.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
const { chromium } = req(process.env.PLAYWRIGHT || "playwright");
const logo = "data:image/png;base64," + readFileSync(join(here, "assets", "shikigami-logo.png")).toString("base64");

const html = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&family=Michroma&display=swap" rel="stylesheet">
<style>
html,body{margin:0;width:1200px;height:630px;overflow:hidden;background:#040506}
.card{position:relative;width:1200px;height:630px;background:radial-gradient(60% 80% at 74% 50%,#0f1620 0%,#06080b 58%,#040506 100%);color:#eceff3;font-family:Geist,system-ui,sans-serif}
.stars{position:absolute;inset:0}
.ring{position:absolute;left:640px;top:85px;width:460px;height:460px}
.logo{position:absolute;left:690px;top:70px;height:490px;filter:drop-shadow(0 0 40px rgba(159,220,255,.25))}
.copy{position:absolute;left:84px;top:0;bottom:0;display:flex;flex-direction:column;justify-content:center;width:600px}
.mark{font:400 58px/1 Michroma,Geist,sans-serif;letter-spacing:.12em;white-space:nowrap;background:linear-gradient(180deg,#ffffff 0%,#d9dee5 30%,#8b949f 55%,#f4f6f9 70%,#b9c1cb 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.tag{margin-top:34px;font:500 40px/1.2 Geist,sans-serif;color:#eceff3;letter-spacing:-.01em}
.sub{margin-top:18px;font:400 24px/1.4 Geist,sans-serif;color:#8d96a1}
.url{position:absolute;left:84px;bottom:56px;font:500 22px 'Geist Mono',monospace;color:#9fdcff;letter-spacing:.04em;display:flex;align-items:center;gap:12px}
.url i{width:8px;height:8px;border-radius:50%;background:#9fdcff;box-shadow:0 0 12px #9fdcff}
.rule{position:absolute;left:84px;right:84px;bottom:110px;height:1px;background:linear-gradient(90deg,#2b323b,rgba(43,50,59,0))}
</style></head><body><div class="card">
<svg class="stars" viewBox="0 0 1200 630">${Array.from({ length: 90 }, (_, i) => { const x = (i * 397) % 1200, y = (i * 211 + (i % 7) * 53) % 630, r = (i % 9 === 0 ? 1.4 : 0.7); return `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff" opacity="${0.15 + (i % 5) * 0.08}"/>`; }).join("")}</svg>
<svg class="ring" viewBox="-100 -100 200 200"><ellipse rx="92" ry="50" transform="rotate(-28)" fill="none" stroke="rgba(201,209,218,.28)" stroke-width=".6"/><ellipse rx="70" ry="30" transform="rotate(20)" fill="none" stroke="rgba(159,220,255,.18)" stroke-width=".5"/></svg>
<img class="logo" src="${logo}" alt="">
<div class="copy"><div class="mark">SHIKIGAMI</div><div class="tag">Sandboxed compute<br>for AI agents</div><div class="sub">Metered by the second. Signed every run.</div></div>
<div class="rule"></div>
<div class="url"><i></i>shikigami.run</div>
</div></body></html>`;

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.setContent(html, { waitUntil: "networkidle" });
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(here, "assets", "og.png"), type: "png" });
await browser.close();
console.log("wrote web/assets/og.png 1200x630");
