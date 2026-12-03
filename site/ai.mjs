// AI gateway: REI spent with the Kuil's redeemAI becomes AI credit for the redeeming wallet, and that credit pays for
// Claude chats on /kuil, priced from the token usage Anthropic reports for each call.
//   SHIKI_ANTHROPIC_KEY (or ANTHROPIC_API_KEY)  set by the operator in /etc/shikigami-ai.env; without it the chat is off
//   SHIKI_AI_MODEL       default claude-opus-5-5
//   SHIKI_AI_IN / SHIKI_AI_OUT   USD per million input / output tokens (default 4 / 20, Claude Opus 5.5 list price)
//   SHIKI_AI_MARGIN      multiplier on that cost (default 1: at cost)
// The USDG behind the credit is sent on chain to the Kuil's AI wallet, which pays the Anthropic bill.
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import Anthropic from "@anthropic-ai/sdk";

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const EVENT = new ethers.Interface(["event RedeemedAI(address indexed who, uint256 amount, bytes32 ref)"]);
const TOPIC = EVENT.getEvent("RedeemedAI").topicHash;
const SYSTEM = `You are the SHIKIGAMI oracle, a helpful assistant on shikigami.run. SHIKIGAMI is sandboxed, per-second compute for AI agents on Robinhood Chain: sealed runs, signed receipts, a non-custodial USDG vault, and the Kuil where $SHIKI holders stake for Reiryoku (REI). Answer any question clearly and concisely. Never give financial advice or price predictions about $SHIKI or any token.`;

export function createAI({ dataDir, provider, kuilInfo, env = process.env }) {
  const FILE = path.join(dataDir, "ai.json");
  const key = env.SHIKI_ANTHROPIC_KEY || env.ANTHROPIC_API_KEY || "";
  const model = env.SHIKI_AI_MODEL || "claude-opus-5-5";
  const pIn = Number(env.SHIKI_AI_IN || 4), pOut = Number(env.SHIKI_AI_OUT || 20), margin = Number(env.SHIKI_AI_MARGIN || 1);
  const client = key ? new Anthropic({ apiKey: key }) : null;
  let db = (() => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { wallets: {}, seen: {}, from: 0 }; } })();
  const save = () => { const t = FILE + ".tmp"; fs.writeFileSync(t, JSON.stringify(db), { mode: 0o600 }); fs.renameSync(t, FILE); };
  const acct = (w) => (db.wallets[w] ??= { credit: 0, spent: 0, redeemed: 0, chats: 0 });
  const busy = new Set();

  /** Reads new RedeemedAI events from the Kuil and credits each ref's wallet (once per log). */
  async function sync() {
    const k = kuilInfo(); if (!k?.kuil) return;
    if (!db.from || db.kuil !== k.kuil) { db.kuil = k.kuil; db.from = k.block; }
    const head = await provider.getBlockNumber();
    for (let a = db.from; a <= head; a += 5000) {
      const b = Math.min(head, a + 4999);
      const logs = await provider.getLogs({ address: k.kuil, topics: [TOPIC], fromBlock: a, toBlock: b });
      for (const l of logs) {
        const id = l.transactionHash + ":" + l.index; if (db.seen[id]) continue;
        const ev = EVENT.parseLog(l), usd = Number(ethers.formatUnits(ev.args.amount, 6));
        const w = ethers.getAddress(ethers.dataSlice(ev.args.ref, 12)).toLowerCase();
        const r = acct(w); r.credit += usd; r.redeemed += usd; db.seen[id] = 1;
        console.log(`ai credit +$${usd} for ${w} (tx ${l.transactionHash})`);
      }
      db.from = b + 1; save();
    }
  }
  let running = null;   // one sync at a time; callers wait for the one in flight
  const tick = () => (running ??= sync().catch((e) => console.error("ai sync:", e.shortMessage || e.message)).finally(() => { running = null; }));
  setInterval(tick, 30_000).unref(); tick();

  const me = (w) => { const r = db.wallets[w] || { credit: 0, spent: 0, redeemed: 0, chats: 0 }; return { enabled: !!client, model, priceIn: pIn * margin, priceOut: pOut * margin, ...r }; };

  async function chat(w, messages) {
    if (!client) throw fail("The AI gateway is not switched on yet (the operator has not added the model key).", 503);
    if (!Array.isArray(messages) || !messages.length) throw fail("Send a message.");
    const msgs = messages.slice(-12).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 4000) })).filter((m) => m.content);
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") throw fail("The last message must be yours.");
    if (msgs[0].role !== "user") msgs.shift();
    const r = acct(w);
    if (r.credit < 0.01) throw fail("No AI credit left. Redeem REI for AI on this page to add credit.", 402);
    if (busy.has(w)) throw fail("One message at a time.", 429);
    busy.add(w);
    try {
      await tick();
      const res = await client.messages.create({ model, max_tokens: 4000, system: SYSTEM, thinking: { type: "adaptive" }, messages: msgs });
      const u = res.usage || {};
      const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.05;
      const cost = ((inTok * pIn + (u.output_tokens || 0) * pOut) / 1e6) * margin;
      r.credit = Math.max(r.credit - cost, -0.05); r.spent += cost; r.chats += 1; save();
      const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      return { reply: text || "(no text in the reply)", cost: Number(cost.toFixed(6)), credit: Number(r.credit.toFixed(6)), stop: res.stop_reason };
    } catch (e) {
      if (e.status && e.status < 500 && !(e instanceof Anthropic.APIError)) throw e;
      console.error("ai chat:", e.message);
      throw fail("The model did not answer. Nothing was charged. Try again shortly.", 502);
    } finally { busy.delete(w); }
  }

  return { me, chat, sync: tick, enabled: () => !!client };
}
