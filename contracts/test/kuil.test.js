const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const T = (n) => ethers.parseUnits(String(n), 18);
const ACC = "0xf49faf2199d49a6f09a59a00201aaaa1990b4a44";
const later = async (s) => { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); };

describe("Kuil + Reiryoku", () => {
  let usd, shiki, vault, kuil, admin, node, alice, bob, eng, ai, treasury, buyback, ka;
  beforeEach(async () => {
    [admin, node, alice, bob, eng, ai, treasury, buyback] = await ethers.getSigners();
    const F = (n) => ethers.getContractFactory(n);
    usd = await (await F("TestUSD")).deploy();
    shiki = await (await F("TestToken")).deploy();
    vault = await (await F("ShikigamiVault")).deploy(await usd.getAddress(), admin.address, node.address, treasury.address, buyback.address, 3000, U(5));
    kuil = await (await F("Kuil")).deploy(await usd.getAddress(), admin.address, await vault.getAddress(), ai.address);
    ka = await kuil.getAddress();
    await kuil.setStakeToken(await shiki.getAddress());
    for (const w of [alice, bob]) { await shiki.mint(w.address, T(1000)); await shiki.connect(w).approve(ka, T(1000)); }
    await usd.mint(eng.address, U(1000)); await usd.connect(eng).approve(ka, U(1000));
  });

  const solvent = async () => {
    const [backing, supply, owed, q] = await kuil.solvency();
    expect(backing).to.be.gte(supply + q);              // hard rule: every REI is backed
    expect(backing + 10n).to.be.gte(supply + owed + q); // what stakers are owed is backed too, up to rounding dust
  };

  it("splits a funding pro rata and mints REI only on claim", async () => {
    await kuil.connect(alice).stake(T(300));
    await kuil.connect(bob).stake(T(100));
    await kuil.connect(eng).fund(U(4));
    expect(await kuil.pending(alice.address)).to.equal(U(3));
    expect(await kuil.pending(bob.address)).to.equal(U(1));
    expect(await kuil.totalSupply()).to.equal(0n);
    await kuil.connect(alice).claim();
    expect(await kuil.balanceOf(alice.address)).to.equal(U(3));
    await solvent();
  });

  it("a stake that arrives after a funding gets nothing from it", async () => {
    await kuil.connect(alice).stake(T(100));
    await kuil.connect(eng).fund(U(2));
    await kuil.connect(bob).stake(T(100));
    expect(await kuil.pending(bob.address)).to.equal(0n);
    await kuil.connect(eng).fund(U(2));
    expect(await kuil.pending(alice.address)).to.equal(U(3));
    expect(await kuil.pending(bob.address)).to.equal(U(1));
    await solvent();
  });

  it("funding with nobody staked is queued for the next stakers", async () => {
    await kuil.connect(eng).fund(U(5));
    expect(await kuil.queued()).to.equal(U(5));
    await kuil.connect(alice).stake(T(10));
    await kuil.connect(eng).fund(U(1));
    expect(await kuil.pending(alice.address)).to.equal(U(6));
    expect(await kuil.queued()).to.equal(0n);
    await solvent();
  });

  it("unstaking stops earning at once and waits the cooldown", async () => {
    await kuil.connect(alice).stake(T(100));
    await kuil.connect(bob).stake(T(100));
    await kuil.connect(alice).requestUnstake(T(100));
    await kuil.connect(eng).fund(U(2));
    expect(await kuil.pending(alice.address)).to.equal(0n);
    expect(await kuil.pending(bob.address)).to.equal(U(2));
    await expect(kuil.connect(alice).withdraw()).to.be.revertedWithCustomError(kuil, "TooEarly");
    await later(24 * 3600);
    await kuil.connect(alice).withdraw();
    expect(await shiki.balanceOf(alice.address)).to.equal(T(1000));
  });

  it("REI is a normal token: transfer and transferFrom", async () => {
    await kuil.connect(alice).stake(T(100));
    await kuil.connect(eng).fund(U(3));
    await kuil.connect(alice).claim();
    await kuil.connect(alice).transfer(bob.address, U(1));
    await kuil.connect(alice).approve(bob.address, U(1));
    await kuil.connect(bob).transferFrom(alice.address, bob.address, U(1));
    expect(await kuil.balanceOf(bob.address)).to.equal(U(2));
    await expect(kuil.connect(bob).transfer(alice.address, U(5))).to.be.revertedWithCustomError(kuil, "Insufficient");
  });

  it("redeemCompute burns REI and puts the USDG in the vault for any account", async () => {
    await kuil.connect(alice).stake(T(100));
    await kuil.connect(eng).fund(U(10));
    await kuil.connect(alice).claim();
    await expect(kuil.connect(alice).redeemCompute(ACC, U(4))).to.emit(kuil, "RedeemedCompute").withArgs(alice.address, ACC, U(4));
    expect((await vault.accounts(ACC)).balance).to.equal(U(4));
    expect(await kuil.totalSupply()).to.equal(U(6));
    // the vault balance can be settled by the node like any deposit
    await vault.connect(node).settle(ACC, U(1), ethers.id("u1"));
    expect((await vault.accounts(ACC)).balance).to.equal(U(3));
    await solvent();
  });

  it("redeemAI burns REI and pays the AI wallet, logged with a reference", async () => {
    await kuil.connect(alice).stake(T(100));
    await kuil.connect(eng).fund(U(10));
    await kuil.connect(alice).claim();
    const ref = ethers.id("ai-account-1");
    await expect(kuil.connect(alice).redeemAI(U(2), ref)).to.emit(kuil, "RedeemedAI").withArgs(alice.address, U(2), ref);
    expect(await usd.balanceOf(ai.address)).to.equal(U(2));
    expect(await kuil.totalSupply()).to.equal(U(8));
    await solvent();
  });

  it("the admin cannot take USDG, and changes wait two days", async () => {
    const fns = kuil.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    for (const bad of ["withdrawUSDG", "sweep", "rescue", "emergencyWithdraw", "skim"]) expect(fns).to.not.include(bad);
    await expect(kuil.connect(alice).proposeWallets(alice.address, alice.address)).to.be.revertedWithCustomError(kuil, "NotAdmin");
    await kuil.proposeWallets(bob.address, bob.address);
    await expect(kuil.acceptWallets()).to.be.revertedWithCustomError(kuil, "TooEarly");
    await later(2 * 24 * 3600);
    await kuil.acceptWallets();
    expect(await kuil.aiWallet()).to.equal(bob.address);
    await expect(kuil.setStakeToken(await usd.getAddress())).to.be.revertedWithCustomError(kuil, "AlreadySet");
  });

  it("stays solvent through a random sequence", async () => {
    const who = [alice, bob];
    for (let i = 0; i < 60; i++) {
      const w = who[i % 2], r = (i * 7919) % 11;
      if (r < 3) await kuil.connect(w).stake(T(1 + r));
      else if (r < 6) await kuil.connect(eng).fund(U(0.37 + r));
      else if (r < 8 && (await kuil.pending(w.address)) > 0n) await kuil.connect(w).claim();
      else if (r === 8 && (await kuil.balanceOf(w.address)) > 0n) await kuil.connect(w).redeemAI(1n, ethers.ZeroHash);
      else if (r === 9 && (await kuil.balanceOf(w.address)) > 0n) await kuil.connect(w).redeemCompute(ACC, 1n);
      else if (r === 10 && (await kuil.stakers(w.address)).staked > 0n) await kuil.connect(w).requestUnstake(1n);
      await solvent();
    }
    // everyone claims: total minted never exceeds what was funded
    for (const w of who) if ((await kuil.pending(w.address)) > 0n) await kuil.connect(w).claim();
    const [backing, supply] = await kuil.solvency();
    expect(backing).to.be.gte(supply);
    expect((await kuil.totalSupply()) + (await kuil.totalToAI()) + (await kuil.totalToCompute())).to.be.lte(await kuil.totalFunded());
  });
});
