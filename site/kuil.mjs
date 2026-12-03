// The Kuil (shrine) on the site: deployed from the owner panel, then used by holders on /kuil.
// Holders stake $SHIKI, claim Reiryoku (REI, 1 REI = 1 USDG), and spend REI on sandbox seconds (redeemCompute)
// or on AI credits (redeemAI, see ai.mjs). The server only reads the chain and prepares transaction data;
// every transaction is signed by the user's own wallet.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ART = JSON.parse(fs.readFileSync(path.join(HERE, "kuil-artifact.json"), "utf8"));
const IFACE = new ethers.Interface(ART.abi);
const ERC20 = new ethers.Interface(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const write = (f, txt) => { const t = f + ".tmp"; fs.writeFileSync(t, txt, { mode: 0o600 }); fs.renameSync(t, f); };

export function createKuil({ dataDir, provider, usdg, rpcPublic, vaultInfo, tokenConfig }) {
  const FILE = path.join(dataDir, "kuil.json"), ENV = path.join(dataDir, "kuil.env"), FUNDER = path.join(dataDir, "funder.address");
  const info = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return null; } };
  const funderAddress = () => { try { const a = fs.readFileSync(FUNDER, "utf8").trim(); return isAddr(a) ? ethers.getAddress(a) : null; } catch { return null; } };
  const contract = (addr) => new ethers.Contract(addr, ART.abi, provider);
  const erc = (addr) => new ethers.Contract(addr, ERC20, provider);
  let decCache = {};
  const decimalsOf = async (addr) => (decCache[addr] ??= Number(await erc(addr).decimals().catch(() => 18)));

  /** What the panel needs to deploy: bytecode + constructor args (usdg, admin = owner wallet, vault, AI wallet). */
  async function deployData(owner, aiWallet) {
    const v = vaultInfo();
    if (!v?.vault) throw fail("Deploy the USDG vault first (step 4): the Kuil sends redeemed REI into it as sandbox seconds.", 409);
    const ai = isAddr(aiWallet) ? ethers.getAddress(aiWallet) : ethers.getAddress(owner);
    const args = IFACE.encodeDeploy([usdg, ethers.getAddress(owner), v.vault, ai]);
    const data = ART.bytecode + args.slice(2);
    let gas = null;
    try { gas = "0x" + ((await provider.estimateGas({ from: owner, data })) * 125n / 100n).toString(16); } catch (e) { console.error("kuil gas estimate:", e.shortMessage || e.message); }
    return { data, gas, vault: v.vault, aiWallet: ai, usdg };
  }

  /** Checks a deploy transaction on chain and switches the site and the funder to that Kuil. */
  async function save(hash) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(hash || ""))) throw fail("Send the deploy transaction hash.");
    const old = info();
    if (old?.tx && old.tx.toLowerCase() === String(hash).toLowerCase()) return old;
    if (old?.kuil) {   // never strand stakes or USDG: a new Kuil only replaces an empty one
      const k = contract(old.kuil);
      let staked = null, held = null;
      try { [staked, held] = await Promise.all([k.totalStaked(), erc(usdg).balanceOf(old.kuil)]); } catch {}
      if (staked == null) throw fail("Could not read the live Kuil from the chain, so it was not replaced. Try again in a minute.", 503);
      if (staked > 0n || held > 0n) throw fail(`A Kuil is already live (${old.kuil}) with stakes or USDG in it. It cannot be replaced.`, 409);
    }
    let rc = null; for (let i = 0; i < 40 && !rc; i++) { rc = await provider.getTransactionReceipt(hash).catch(() => null); if (!rc) await new Promise((r) => setTimeout(r, 1500)); }
    if (!rc || rc.status !== 1 || !rc.contractAddress) throw fail("That transaction did not deploy a contract.");
    const tx = await provider.getTransaction(hash);
    if (!tx || String(tx.data).toLowerCase().slice(0, ART.bytecode.length) !== ART.bytecode.toLowerCase()) throw fail("That contract is not the Kuil.");
    const k = contract(rc.contractAddress);
    const [u, admin, vault, aiWallet] = await Promise.all([k.usdg(), k.admin(), k.vault(), k.aiWallet()]);
    if (u.toLowerCase() !== usdg.toLowerCase()) throw fail("That Kuil does not use USDG.");
    if (vault.toLowerCase() !== String(vaultInfo()?.vault || "").toLowerCase()) throw fail("That Kuil does not point at the live vault.");
    const net = await provider.getNetwork();
    const out = { kuil: ethers.getAddress(rc.contractAddress), admin, vault, aiWallet, usdg, block: rc.blockNumber, tx: hash, chainId: Number(net.chainId), at: new Date().toISOString() };
    write(FILE, JSON.stringify(out, null, 1));
    // read by shikigami-funder (EnvironmentFile); writing it restarts the funder through shikigami-kuil.path
    write(ENV, [`SHIKI_CHAIN_RPC=${rpcPublic}`, `SHIKI_KUIL=${out.kuil}`, `SHIKI_USDG=${usdg}`, ""].join("\n"));
    return out;
  }

  /** Panel view: the Kuil, its stake token, and the funder's balances. */
  async function panelView() {
    const k = info(), f = funderAddress(), out = { kuil: k, funder: f ? { address: f } : null, stakeToken: null };
    try {
      if (f) { const [eth, u] = await Promise.all([provider.getBalance(f), erc(usdg).balanceOf(f)]); out.funder.eth = ethers.formatEther(eth); out.funder.usdg = ethers.formatUnits(u, 6); out.funder.low = eth < ethers.parseEther("0.0003"); }
      if (k?.kuil) { const s = await contract(k.kuil).shiki(); out.stakeToken = s === ethers.ZeroAddress ? null : s; }
    } catch {}
    return out;
  }

  /** Owner transactions: set the stake token (once), send USDG to the funder. */
  async function adminTx(owner, action, amount) {
    const k = info();
    if (action === "stake-token") {
      if (!k?.kuil) throw fail("Deploy the Kuil first.");
      const ca = tokenConfig().ca; if (!isAddr(ca)) throw fail("Post the CA first (step 1).");
      if (k.admin.toLowerCase() !== owner.toLowerCase()) throw fail(`Only the Kuil admin (${k.admin}) can set the stake token. Sign in with that wallet.`);
      if ((await contract(k.kuil).shiki()) !== ethers.ZeroAddress) throw fail("The stake token is already set. It can only be set once.", 409);
      return { tx: { to: k.kuil, data: IFACE.encodeFunctionData("setStakeToken", [ca]), value: "0x0" }, ca };
    }
    if (action === "fund-usdg") {
      const f = funderAddress(); if (!f) throw fail("The funder address is not set up on the server yet.");
      const amt = parseAmount(amount, 6, 100000);
      return { tx: { to: usdg, data: ERC20.encodeFunctionData("transfer", [f, amt]), value: "0x0" }, to: f };
    }
    throw fail("Unknown action.");
  }

  /** Public view for /kuil: totals, and the wallet's position when one is given. */
  async function view(wallet) {
    const k = info();
    if (!k?.kuil) return { live: false };
    const c = contract(k.kuil);
    const [shiki, totalStaked, totalFunded, totalSupply, totalOwed, toCompute, toAI, fundings, queued] = await Promise.all([
      c.shiki(), c.totalStaked(), c.totalFunded(), c.totalSupply(), c.totalOwed(), c.totalToCompute(), c.totalToAI(), c.fundings(), c.queued()]);
    const live = shiki !== ethers.ZeroAddress, dec = live ? await decimalsOf(shiki) : 18, sym = tokenConfig().symbol || "SHIKI";
    const out = { live: true, open: live, kuil: k.kuil, shiki: live ? shiki : null, symbol: sym, decimals: dec, cooldownHours: 24,
      totals: { staked: ethers.formatUnits(totalStaked, dec), funded: ethers.formatUnits(totalFunded, 6), rei: ethers.formatUnits(totalSupply, 6), owed: ethers.formatUnits(totalOwed, 6),
        toCompute: ethers.formatUnits(toCompute, 6), toAI: ethers.formatUnits(toAI, 6), fundings: Number(fundings), queued: ethers.formatUnits(queued, 6) } };
    if (isAddr(wallet)) {
      const w = ethers.getAddress(wallet);
      const [s, pend, rei] = await Promise.all([c.stakers(w), c.pending(w), c.balanceOf(w)]);
      out.me = { wallet: w, staked: ethers.formatUnits(s.staked, dec), cooling: ethers.formatUnits(s.cooling, dec), unlockAt: Number(s.unlockAt) || null,
        pending: ethers.formatUnits(pend, 6), rei: ethers.formatUnits(rei, 6) };
      if (live) { const t = erc(shiki); const [bal, al] = await Promise.all([t.balanceOf(w), t.allowance(w, k.kuil)]); out.me.balance = ethers.formatUnits(bal, dec); out.me.allowance = ethers.formatUnits(al, dec); }
    }
    return out;
  }

  /** Transaction data for a holder action; the holder's wallet signs and sends it. */
  async function tx({ action, wallet, amount, account }) {
    const k = info(); if (!k?.kuil) throw fail("The Kuil is not open yet.", 409);
    if (!isAddr(wallet)) throw fail("Connect a wallet first.");
    const c = contract(k.kuil), shiki = await c.shiki();
    const call = (fn, args = []) => ({ to: k.kuil, data: IFACE.encodeFunctionData(fn, args), value: "0x0" });
    if (action === "claim") return call("claim");
    if (action === "withdraw") return call("withdraw");
    if (action === "approve" || action === "stake" || action === "unstake") {
      if (shiki === ethers.ZeroAddress) throw fail("Staking opens once the token is set at launch.", 409);
      const amt = parseAmount(amount, await decimalsOf(shiki));
      if (action === "approve") return { to: shiki, data: ERC20.encodeFunctionData("approve", [k.kuil, amt]), value: "0x0" };
      return call(action === "stake" ? "stake" : "requestUnstake", [amt]);
    }
    if (action === "redeem-compute") {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(account || ""))) throw fail("Enter your SHIKIGAMI account id (0x…, from `shikigami account --cloud`).");
      return call("redeemCompute", [String(account).toLowerCase(), parseAmount(amount, 6)]);
    }
    if (action === "redeem-ai") return call("redeemAI", [parseAmount(amount, 6), aiRef(wallet)]);
    throw fail("Unknown action.");
  }

  return { info, deployData, save, panelView, adminTx, view, tx, funderAddress, ART };
}

/** The AI account a redeemAI credits: the redeeming wallet, left-padded to 32 bytes. */
export const aiRef = (wallet) => ethers.zeroPadValue(ethers.getAddress(wallet), 32);

function parseAmount(v, dec, max) {
  const s = String(v ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw fail("Enter an amount.");
  let a; try { a = ethers.parseUnits(s, dec); } catch { throw fail("Too many decimals in that amount."); }
  if (a <= 0n) throw fail("Enter an amount above zero.");
  if (max && a > ethers.parseUnits(String(max), dec)) throw fail("That amount is too large.");
  return a;
}
