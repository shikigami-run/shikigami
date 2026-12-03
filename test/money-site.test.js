// Website: owner panel allowlist, client address behind nginx, holder tier from the day's balance snapshot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createExtras } from "../site/extras.mjs";

const require = createRequire(new URL("../site/package.json", import.meta.url));
const { ethers } = require("ethers");
const PORT = 18000 + Math.floor(Math.random() * 2000), URL_ = `http://127.0.0.1:${PORT}`;
let proc, dir;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "shiki-site-"));
  proc = spawn(process.execPath, ["site/server.mjs"], { env: { ...process.env, PORT: String(PORT), DATA: dir, HOLDER_SWEEP: "0", SHIKI_OWNER_WALLETS: "", OWNER_WALLETS: "" }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { await fetch(URL_ + "/api/holder"); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error("site did not start");
});
after(() => { proc?.kill(); try { rmSync(dir, { recursive: true, force: true }); } catch {} });

async function signIn(w) {
  const post = (p, b) => fetch(URL_ + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const { nonce, message } = await (await post("/api/auth/nonce", { wallet: w.address })).json();
  const r = await post("/api/auth/verify", { wallet: w.address, nonce, signature: await w.signMessage(message) });
  return /q_s=([0-9a-f]{64})/.exec(r.headers.get("set-cookie"))[1];
}

test("owner panel: the panel key alone is not enough; only the first signed-in wallet (or the allowlist) is owner", async () => {
  const key = JSON.parse(readFileSync(join(dir, "token", "panel.json"), "utf8")).key;
  const a = ethers.Wallet.createRandom(), b = ethers.Wallet.createRandom();
  const me = async (cookie, k) => (await fetch(URL_ + "/api/panel/me", { headers: { cookie: "q_s=" + cookie, "x-panel-key": k } })).json();
  const ca = await signIn(a), cb = await signIn(b);
  assert.equal((await me(ca, "wrong")).owner, false, "no key, no owner");
  assert.equal((await me(ca, key)).owner, true, "first wallet with the key claims the panel");
  assert.equal((await me(cb, key)).owner, false, "a second wallet with the key is refused");
  const r = await fetch(URL_ + "/api/panel/vault-bytecode", { headers: { cookie: "q_s=" + cb, "x-panel-key": key } });
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(readFileSync(join(dir, "panel-owner.json"), "utf8")).wallet, a.address.toLowerCase());
});

test("rate limit keys on the address nginx saw (right-most X-Forwarded-For), not a forged left entry", async () => {
  let last = 0;
  for (let i = 0; i < 125; i++) {
    const r = await fetch(URL_ + "/api/holder", { headers: { "x-forwarded-for": `10.9.${i >> 8}.${i & 255}, 203.0.113.7` } });
    last = r.status;
  }
  assert.equal(last, 429);
});

test("holder tier counts min(balance now, balance at the day's first block): moved tokens earn once", async () => {
  const d = mkdtempSync(join(tmpdir(), "shiki-ex-"));
  const ca = "0x" + "c".repeat(40), A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);
  const dayStart = Math.floor(Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z") / 1000);
  const head = 5000, tsOf = (n) => dayStart - 2500 + n;            // block 2500 is the first of today
  const balances = { [A]: { before: 5_000_000, now: 0 }, [B]: { before: 0, now: 5_000_000 } };   // A sent its tokens to B today
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const provider = {
    async getBlockNumber() { return head; },
    async getBlock(n) { return { timestamp: tsOf(n === "latest" ? head : Number(n)) }; },
    async call(tx) {
      const who = "0x" + tx.data.slice(34, 74), b = balances[who] || { before: 0, now: 0 };
      const old = tx.blockTag != null && Number(tx.blockTag) < head;
      return coder.encode(["uint256"], [ethers.parseUnits(String(old ? b.before : b.now), 18)]);
    },
  };
  const ex = createExtras({ token: { provider, config: () => ({ ca, symbol: "SHIKIGAMI" }) }, dataDir: d, env: { HOLDER_SWEEP: "0" } });
  try {
    assert.equal(await ex.dayStartBlock(new Date().toISOString().slice(0, 10)), 2500);
    assert.equal((await ex.countedBalance(A)).counted, 0, "A no longer holds them");
    assert.equal((await ex.countedBalance(B)).counted, 0, "B only got them today: they count from tomorrow");
    balances[A] = { before: 1_000_000, now: 2_000_000 };
    assert.equal((await ex.countedBalance(A)).counted, 1_000_000, "a buy during the day does not raise today's tier");
  } finally { rmSync(d, { recursive: true, force: true }); }
});
