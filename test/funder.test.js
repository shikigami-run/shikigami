import { test } from "node:test";
import assert from "node:assert/strict";
import { fundOnce } from "../site/funder.mjs";

function fakes(balance, allowance = 0n) {
  const calls = [];
  const usdg = { balanceOf: async () => balance, allowance: async () => allowance,
    approve: async (s, a) => { calls.push(["approve", a]); allowance = a; return { wait: async () => ({}) }; } };
  const kuil = { getAddress: async () => "0xkuil", fund: async (a) => { calls.push(["fund", a]); return { hash: "0xtx", wait: async () => ({ blockNumber: 7 }) }; } };
  return { usdg, kuil, calls };
}

test("funder sends 1/24 of its balance, approving once", async () => {
  const f = fakes(24_000_000n);
  const r = await fundOnce({ usdg: f.usdg, kuil: f.kuil, from: "0xme" });
  assert.equal(r.amount, 1_000_000n);
  assert.deepEqual(f.calls.map((c) => c[0]), ["approve", "fund"]);
});

test("funder skips below the minimum and sends small balances in minimum steps", async () => {
  assert.ok((await fundOnce({ ...fakes(10_000n), from: "0xme" })).skipped);
  const f = fakes(300_000n, 10n ** 30n);
  const r = await fundOnce({ usdg: f.usdg, kuil: f.kuil, from: "0xme" });
  assert.equal(r.amount, 50_000n);
  const g = fakes(80_000n, 10n ** 30n);
  assert.equal((await fundOnce({ usdg: g.usdg, kuil: g.kuil, from: "0xme" })).amount, 80_000n);
});
