// End to end against a local chain: SHIKI_TEST_CHAIN=http://127.0.0.1:8545 (cd contracts && npx hardhat node)
// Deposit -> credited once after confirmations -> used compute settled on chain by the settler -> refund request freezes
// the account -> refund executes -> ledger and vault agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { openLedger } from "../server/ledger.js";
import { watchDeposits } from "../server/deposits.js";

const RPC = process.env.SHIKI_TEST_CHAIN;
test("vault: deposit, settle, refund request, refund", { skip: !RPC && "set SHIKI_TEST_CHAIN to a local hardhat node" }, async () => {
  const require = createRequire(new URL("../contracts/package.json", import.meta.url));
  const { ethers } = require("ethers");
  const art = (n) => require(`./artifacts/contracts/${n}.sol/${n}.json`);
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { pollingInterval: 200 });
  const [admin, alice, nodeS, treasury, buyback] = await Promise.all([0, 1, 2, 3, 4].map((i) => provider.getSigner(i)));
  const usd = await new ethers.ContractFactory(art("TestUSD").abi, art("TestUSD").bytecode, admin).deploy();
  const vault = await new ethers.ContractFactory(art("ShikigamiVault").abi, art("ShikigamiVault").bytecode, admin)
    .deploy(await usd.getAddress(), await admin.getAddress(), await nodeS.getAddress(), await treasury.getAddress(), await buyback.getAddress(), 3000, 5_000_000n);
  const va = await vault.getAddress();
  const from = (await vault.deploymentTransaction().wait()).blockNumber;
  await (await usd.mint(await alice.getAddress(), 5_000_000n)).wait();
  const acc = "0x" + "ab".repeat(20);
  await (await usd.connect(alice).approve(va, 3_000_000n)).wait();
  await (await vault.connect(alice).deposit(acc, 1_250_000n)).wait();
  await (await vault.connect(alice).deposit(acc, 750_000n)).wait();

  const ledger = openLedger(":memory:");
  let woke = null;
  const w = watchDeposits({ ledger, rpc: RPC, vault: va, from, confirmations: 1, onRefundRequest: (a) => (woke = a) });
  assert.equal(await w.scan(), 1);                       // newest block has 0 confirmations: waits
  assert.equal(ledger.account(acc).balance, 1_250_000n);
  await provider.send("evm_mine", []);
  assert.equal(await w.scan(), 1);
  assert.equal(ledger.account(acc).balance, 2_000_000n);
  ledger.setMeta(`vault:${va.toLowerCase()}:next`, from); // a rescan never credits twice
  assert.equal(await w.scan(), 0);
  assert.equal(ledger.account(acc).balance, 2_000_000n);

  // compute used: 0.4 USDG from the vault part
  ledger.openSession({ id: "0x" + "1".repeat(64), account: acc, worker: "shell", rate: 400n, budget: 500_000n, opened: Date.now() });
  ledger.closeSession("0x" + "1".repeat(64), { closed: Date.now(), seconds: 1000, paid: 400_000n, status: "completed", receipt: "{}" });
  assert.equal(ledger.account(acc).unsettled, 400_000n);

  // settler (its own process in production) charges it on chain
  const { createSettler } = await import("../site/settler.mjs");
  const settler = createSettler({ ledger, vault: va, wallet: nodeS, min: 0n });
  assert.equal(await settler.run(false), 1);
  assert.equal(ledger.account(acc).unsettled, 0n);
  assert.equal(await usd.balanceOf(await treasury.getAddress()), 120_000n);
  assert.equal(await usd.balanceOf(await buyback.getAddress()), 280_000n);
  assert.equal((await vault.accounts(acc)).balance, ledger.account(acc).balance, "ledger and vault agree");

  // refund: request -> account frozen -> wait the delay -> refund -> balance 0 on both sides
  await (await vault.connect(alice).requestRefund(acc, ethers.MaxUint256)).wait();
  await provider.send("evm_mine", []);
  await w.scan();
  assert.equal(woke, acc); assert.equal(ledger.account(acc).frozen, true);
  await provider.send("evm_increaseTime", [601]); await provider.send("evm_mine", []);
  await (await vault.connect(alice).refund(acc)).wait();
  await provider.send("evm_mine", []);
  await w.scan();
  const a = ledger.account(acc);
  assert.equal(a.balance, 0n); assert.equal(a.frozen, false);
  assert.equal((await vault.accounts(acc)).balance, 0n);
  assert.equal(await usd.balanceOf(await alice.getAddress()), 5_000_000n - 400_000n, "alice got back everything she did not use");
});
