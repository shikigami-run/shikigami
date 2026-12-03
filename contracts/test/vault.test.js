const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const ACC = "0xf49faf2199d49a6f09a59a00201aaaa1990b4a44";
const ACC2 = "0x1111111111111111111111111111111111111111";
const U = (n) => BigInt(Math.round(n * 1e6));
const later = async (s) => { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); };
const H = ethers.id("receipts");
let uid = 0; const N = () => ethers.id("usage " + ++uid);   // a fresh settlement id

describe("ShikigamiVault (non-custodial)", () => {
  let usd, vault, admin, node, alice, bob, treasury, buyback, va;
  beforeEach(async () => {
    [admin, node, alice, bob, treasury, buyback] = await ethers.getSigners();
    usd = await (await ethers.getContractFactory("TestUSD")).deploy();
    vault = await (await ethers.getContractFactory("ShikigamiVault")).deploy(await usd.getAddress(), admin.address, node.address, treasury.address, buyback.address, 3000, U(5));
    va = await vault.getAddress();
    await usd.mint(alice.address, U(100)); await usd.mint(bob.address, U(100));
    await usd.connect(alice).approve(va, U(100)); await usd.connect(bob).approve(va, U(100));
  });

  it("deposit credits the account, first depositor is the payer", async () => {
    await expect(vault.connect(alice).deposit(ACC, U(10))).to.emit(vault, "Deposit").withArgs(ACC, alice.address, U(10));
    await vault.connect(bob).deposit(ACC, U(2));
    const a = await vault.accounts(ACC);
    expect(a.balance).to.equal(U(12)); expect(a.payer).to.equal(alice.address);
    expect(await vault.totalBalance()).to.equal(U(12));
  });

  it("refuses zero amount, zero account, missing approval", async () => {
    await expect(vault.connect(alice).deposit(ACC, 0)).to.be.revertedWithCustomError(vault, "ZeroAmount");
    await expect(vault.connect(alice).deposit("0x" + "00".repeat(20), 1)).to.be.revertedWithCustomError(vault, "ZeroAccount");
    await usd.connect(alice).approve(va, 0);
    await expect(vault.connect(alice).deposit(ACC, 1)).to.be.reverted;
  });

  it("admin has no way to take user funds", async () => {
    await vault.connect(alice).deposit(ACC, U(10));
    const fns = vault.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns).to.not.include("withdraw");
    expect(fns).to.not.include("sweep");
    await expect(vault.connect(admin).settle(ACC, U(1), H)).to.be.revertedWithCustomError(vault, "NotNode");
    await expect(vault.connect(admin).refund(ACC)).to.be.revertedWithCustomError(vault, "NotPayer");
    await expect(vault.connect(admin).requestRefund(ACC, U(1))).to.be.revertedWithCustomError(vault, "NotPayer");
  });

  it("node settles used compute and splits 30/70 to treasury and buyback", async () => {
    await vault.connect(alice).deposit(ACC, U(10));
    await expect(vault.connect(node).settle(ACC, U(1), H)).to.emit(vault, "Settle").withArgs(ACC, U(1), U(0.3), U(0.7), H);
    expect(await usd.balanceOf(treasury.address)).to.equal(U(0.3));
    expect(await usd.balanceOf(buyback.address)).to.equal(U(0.7));
    expect((await vault.accounts(ACC)).balance).to.equal(U(9));
    expect(await vault.totalToBuyback()).to.equal(U(0.7));
  });

  it("node cannot settle more than the balance or the daily cap", async () => {
    await vault.connect(alice).deposit(ACC, U(20));
    await expect(vault.connect(node).settle(ACC, U(21), N())).to.be.revertedWithCustomError(vault, "OverBalance");
    await vault.connect(node).settle(ACC, U(4), N());
    await expect(vault.connect(node).settle(ACC, U(1.5), N())).to.be.revertedWithCustomError(vault, "OverDailyCap");
    await later(86400);
    await vault.connect(node).settle(ACC, U(5), N());
    expect((await vault.accounts(ACC)).balance).to.equal(U(11));
  });

  it("payer refunds the unused balance after the delay; nobody else can", async () => {
    await vault.connect(alice).deposit(ACC, U(10));
    await expect(vault.connect(bob).requestRefund(ACC, U(5))).to.be.revertedWithCustomError(vault, "NotPayer");
    await vault.connect(alice).requestRefund(ACC, ethers.MaxUint256);
    await expect(vault.connect(alice).refund(ACC)).to.be.revertedWithCustomError(vault, "TooEarly");
    await vault.connect(node).settle(ACC, U(1), N());                // last seconds settled inside the window
    await later(600);
    const before = await usd.balanceOf(alice.address);
    await expect(vault.connect(alice).refund(ACC)).to.emit(vault, "Refund").withArgs(ACC, alice.address, U(9));
    expect((await usd.balanceOf(alice.address)) - before).to.equal(U(9));
    expect((await vault.accounts(ACC)).balance).to.equal(0);
    expect(await vault.totalBalance()).to.equal(0);
    await expect(vault.connect(alice).refund(ACC)).to.be.revertedWithCustomError(vault, "NoRefund");
  });

  it("payer can hand refund rights over", async () => {
    await vault.connect(alice).deposit(ACC, U(3));
    await vault.connect(alice).setPayer(ACC, bob.address);
    await vault.connect(bob).requestRefund(ACC, U(3)); await later(600);
    await vault.connect(bob).refund(ACC);
    expect(await usd.balanceOf(bob.address)).to.equal(U(103));
  });

  it("a new node only takes effect after 2 days", async () => {
    await expect(vault.connect(bob).proposeNode(bob.address)).to.be.revertedWithCustomError(vault, "NotAdmin");
    await vault.proposeNode(bob.address);
    await expect(vault.acceptNode()).to.be.revertedWithCustomError(vault, "TooEarly");
    await later(2 * 86400);
    await vault.acceptNode();
    expect(await vault.node()).to.equal(bob.address);
  });

  it("tokens held always cover every balance", async () => {
    await vault.connect(alice).deposit(ACC, U(7)); await vault.connect(bob).deposit(ACC2, U(4));
    await vault.connect(node).settleMany([ACC, ACC2], [U(1), U(2)], [N(), N()]);
    expect(await usd.balanceOf(va)).to.equal(await vault.totalBalance());
    expect(await vault.totalBalance()).to.equal(U(8));
  });
  it("a usage id settles only once (settle reverts, settleMany skips)", async () => {
    await vault.connect(alice).deposit(ACC, U(10));
    const id = N();
    await vault.connect(node).settle(ACC, U(1), id);
    expect(await vault.usedUsage(id)).to.equal(true);
    await expect(vault.connect(node).settle(ACC, U(1), id)).to.be.revertedWithCustomError(vault, "UsageUsed");
    await expect(vault.connect(node).settle(ACC, U(1), ethers.ZeroHash)).to.be.revertedWithCustomError(vault, "UsageUsed");
    await expect(vault.connect(node).settleMany([ACC], [U(1)], [id])).to.emit(vault, "SettleSkipped").withArgs(ACC, U(1), id, 2);
    expect((await vault.accounts(ACC)).balance).to.equal(U(9));
  });

  it("settleMany skips a bad row (over balance / over cap) and settles the rest", async () => {
    await vault.connect(alice).deposit(ACC, U(10)); await vault.connect(bob).deposit(ACC2, U(1));
    const [a, b, c] = [N(), N(), N()];
    const tx = vault.connect(node).settleMany([ACC, ACC2, ACC], [U(2), U(3), U(4)], [a, b, c]);
    await expect(tx).to.emit(vault, "SettleSkipped").withArgs(ACC2, U(3), b, 3);
    await expect(tx).to.emit(vault, "SettleSkipped").withArgs(ACC, U(4), c, 4);   // 2 + 4 > cap 5
    expect((await vault.accounts(ACC)).balance).to.equal(U(8));
    expect((await vault.accounts(ACC2)).balance).to.equal(U(1));
    expect(await vault.usedUsage(b)).to.equal(false);
    await expect(vault.connect(alice).settleMany([ACC], [U(1)], [N()])).to.be.revertedWithCustomError(vault, "NotNode");
    await expect(vault.connect(node).settleMany([ACC], [U(1), U(2)], [N()])).to.be.revertedWithCustomError(vault, "LengthMismatch");
  });

  it("treasury/buyback wallets only change after a 2-day delay", async () => {
    await expect(vault.connect(bob).proposeWallets(bob.address, bob.address)).to.be.revertedWithCustomError(vault, "NotAdmin");
    expect(vault.interface.fragments.map((f) => f.name)).to.not.include("setWallets");
    await vault.proposeWallets(bob.address, alice.address);
    await expect(vault.acceptWallets()).to.be.revertedWithCustomError(vault, "TooEarly");
    expect(await vault.treasury()).to.equal(treasury.address);
    await vault.connect(alice).deposit(ACC, U(1));
    await vault.connect(node).settle(ACC, U(1), N());                // still paid to the old wallets meanwhile
    expect(await usd.balanceOf(treasury.address)).to.equal(U(0.3));
    await later(2 * 86400);
    await expect(vault.connect(bob).acceptWallets()).to.be.revertedWithCustomError(vault, "NotAdmin");
    await expect(vault.acceptWallets()).to.emit(vault, "Wallets").withArgs(bob.address, alice.address);
    expect(await vault.treasury()).to.equal(bob.address); expect(await vault.buyback()).to.equal(alice.address);
  });

  it("a 1-unit first deposit by someone else cannot take the real depositor's refund", async () => {
    await vault.connect(bob).deposit(ACC, 1n);                       // bob front-runs with dust and becomes `payer`
    await vault.connect(alice).deposit(ACC, U(10));
    expect((await vault.accounts(ACC)).payer).to.equal(bob.address);
    await vault.connect(bob).requestRefund(ACC, ethers.MaxUint256);
    await vault.connect(alice).requestRefund(ACC, ethers.MaxUint256);
    await later(600);
    await expect(vault.connect(bob).refund(ACC)).to.emit(vault, "Refund").withArgs(ACC, bob.address, 1n);
    await expect(vault.connect(alice).refund(ACC)).to.emit(vault, "Refund").withArgs(ACC, alice.address, U(10));
    expect(await vault.totalBalance()).to.equal(0);
    // after compute is settled, a depositor gets back at most what is still unused
    await vault.connect(alice).deposit(ACC, U(4));
    await vault.connect(node).settle(ACC, U(3), N());
    await vault.connect(alice).requestRefund(ACC, ethers.MaxUint256); await later(600);
    await expect(vault.connect(alice).refund(ACC)).to.emit(vault, "Refund").withArgs(ACC, alice.address, U(1));
  });
});
