// The owner panel's backend (/panel). The server never holds a key and never sends a transaction. It:
//   1. keeps the CA, which only an owner wallet may set (signed-in with the game's wallet sign-in);
//   2. builds buy-and-burn transactions for a dollar amount: the owner's wallet pays ETH and every token bought goes straight
//      to 0x…dEaD in the same transaction. Two routes, picked from the CA:
//        - Midgard's own pool (the CA is $MEAD from data/contracts.json): ETH/MEAD Uniswap v4 pool with MeadHook,
//        - a Pons launch: the Pons curve, or its Uniswap v4 pool after graduation;
//      every transaction is simulated on the chain first (eth_simulateV1) and refused if no token would reach 0x…dEaD;
//   3. logs burns only after checking the transaction on chain (a Transfer of the CA to 0x…dEaD or 0x0 in a successful tx).
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import crypto from "node:crypto";
const require_random = () => crypto.randomBytes(9).toString("hex");

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const lc = (a) => String(a || "").toLowerCase();
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
export const DEAD = "0x000000000000000000000000000000000000dEaD";
const ZERO = ethers.ZeroAddress, POOL_CREATED = 2, SLIPPAGE_BPS = 500n;
// Robinhood Chain (4663): Pons factory and hook, the Uniswap v4 Universal Router and PoolManager
const PONS_FACTORY = "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e", PONS_HOOK = "0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044";
const FACTORY_ABI = ["function getLaunchedToken(address token) view returns (tuple(address token, address curve, address deployer, address creatorFeeRecipient, address pairToken, uint256 graduationThreshold, uint24 poolFee, int24 tickSpacing, uint16 creatorTaxBps, bool buybackEnabled, uint8 phase, uint256 sweptQuote, uint256 sweptTokens, uint256 sweptAt, bool exists))"];
const CURVE = new ethers.Interface(["function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) payable returns (uint256)", "function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)"]);
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function symbol() view returns (string)"];
const ERC20_IF = new ethers.Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
const ROUTER_IF = new ethers.Interface(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const TRANSFER = ethers.id("Transfer(address,address,uint256)");
const coder = ethers.AbiCoder.defaultAbiCoder();

export function createToken({ dataDir, rpc = process.env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com", chainId = Number(process.env.CHAIN_ID || 4663),
  router = process.env.V4_ROUTER || "0x8876789976dEcBfCbBbe364623C63652db8C0904", poolManager = process.env.POOL_MANAGER || "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  explorer = process.env.EXPLORER || "https://robinhoodchain.blockscout.com", maxUsd = Number(process.env.BURN_MAX_USD || 5000), ethUsdOverride = Number(process.env.ETH_USD || 0) } = {}) {
  const DIR = path.join(dataDir, "token"); fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")); } catch { return d; } };
  const write = (f, v) => { const p = path.join(DIR, f), tmp = `${p}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(tmp, p); };
  const provider = new ethers.JsonRpcProvider(rpc.split(",")[0].trim(), chainId, { staticNetwork: true, cacheTimeout: -1 });
  const contracts = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, "contracts.json"), "utf8")); } catch { return null; } };
  async function again(fn, tries = 5) { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= tries - 1) throw e; await new Promise((r) => setTimeout(r, 400 * (i + 1))); } } }

  const config = () => ({ ca: "", symbol: "SHIKI", ...read("token.json", {}) });

  // ---------- which route a CA takes ----------
  const routeCache = new Map();
  async function routeOf(token) {
    const k = lc(token), c = routeCache.get(k); if (c && Date.now() - c.at < 30_000) return c.v;
    let v = null; const m = contracts();
    if (m?.mead && lc(m.mead) === k && m.hook) v = { kind: "midgard", phase: POOL_CREATED, pool: { fee: 0, tickSpacing: 60, hooks: m.hook }, owners: [m.owner, m.treasury].filter(isAddr).map(lc), devWallets: [m.treasury].filter(isAddr).map(lc) };
    else {
      const l = await again(() => new ethers.Contract(PONS_FACTORY, FACTORY_ABI, provider).getLaunchedToken(token)).catch(() => null);
      if (l?.exists) v = { kind: "pons", curve: l.curve, pairToken: l.pairToken, phase: Number(l.phase), pool: { fee: Number(l.poolFee), tickSpacing: Number(l.tickSpacing), hooks: PONS_HOOK }, owners: [lc(l.deployer)], devWallets: [lc(l.deployer)] };
    }
    routeCache.set(k, { at: Date.now(), v }); return v;
  }

  // ---------- owners ----------
  // the panel lives at a private address (/owner-<key>); the first wallet that signs in there becomes the owner, then it is locked
  const panelCfg = () => { let c = read("panel.json", null); if (!c?.key) { c = { key: require_random(), owner: null }; write("panel.json", c); } return c; };
  const panelKey = () => panelCfg().key;
  panelCfg();   // make the private address at start-up
  function claim(wallet, key) {
    const c = panelCfg(); if (!key || String(key) !== c.key) throw bad("This is not the owner panel address.", 403);
    if (!isAddr(wallet)) throw bad("Connect a wallet first.");
    if (c.owner && c.owner !== lc(wallet)) throw bad("This panel already belongs to another wallet.", 403);
    if (!c.owner && configuredOwners().length && !configuredOwners().includes(lc(wallet))) throw bad("This wallet is not an owner of the panel.", 403);
    if (!c.owner) write("panel.json", { ...c, owner: lc(wallet), claimedAt: new Date().toISOString() });
    return { owner: lc(wallet) };
  }
  const configuredOwners = () => { const m = contracts(); return [...new Set([...envOwners(), ...[m?.owner, m?.treasury].filter(isAddr).map(lc)])]; };
  const envOwners = () => (process.env.OWNER_WALLETS || "").split(",").map((s) => lc(s.trim())).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
  async function owners() {
    const list = new Set(envOwners()), m = contracts(), claimed = read("panel.json", null)?.owner; if (claimed) list.add(claimed);
    for (const a of [m?.owner, m?.treasury]) if (isAddr(a)) list.add(lc(a));
    const ca = config().ca; if (ca) { const r = await routeOf(ca).catch(() => null); for (const a of r?.owners || []) list.add(a); }
    return [...list];
  }
  const isOwner = async (w) => !!w && (await owners()).includes(lc(w));

  /** Owner only: sets the CA shown on the site. It must be Midgard's $MEAD or a native-ETH Pons launch. */
  async function setCa(ca, wallet) {   // the panel route has already checked the private key or the owner
    if (!isAddr(String(ca || "").trim())) throw bad("Paste the 0x… contract address (42 characters).");
    ca = ethers.getAddress(String(ca).trim());
    routeCache.delete(lc(ca)); const r = await routeOf(ca);
    if (!r) throw bad("That address is not a Pons launch on Robinhood Chain. Check the CA.");
    if (r.kind === "pons" && r.pairToken !== ZERO) throw bad("Only native-ETH Pons launches are supported.");
    let symbol = config().symbol || "SHIKI"; try { symbol = String(await again(() => new ethers.Contract(ca, ERC20, provider).symbol())).replace(/^\$/, "").slice(0, 16); } catch {}
    write("token.json", { ca, symbol, route: r.kind, setBy: lc(wallet), setAt: new Date().toISOString() }); cache = null;
    return { ca, symbol, route: r.kind };
  }

  // ---------- prices ----------
  let ethUsdCache = { at: 0, v: 0 };
  async function ethUsd() {
    if (ethUsdOverride > 0) return ethUsdOverride;
    if (Date.now() - ethUsdCache.at < 60_000 && ethUsdCache.v) return ethUsdCache.v;
    for (const [url, pick] of [["https://api.coinbase.com/v2/prices/ETH-USD/spot", (j) => +j.data.amount], ["https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd", (j) => +j.ethereum.usd]]) {
      try { const v = pick(await (await fetch(url, { signal: AbortSignal.timeout(6000) })).json()); if (v > 0) { ethUsdCache = { at: Date.now(), v }; return v; } } catch {}
    }
    if (ethUsdCache.v) return ethUsdCache.v;
    throw bad("Could not read the ETH price. Try again in a minute.", 503);
  }
  const poolId = (token, k) => ethers.keccak256(coder.encode(["address", "address", "uint24", "int24", "address"], [ZERO, token, k.fee, k.tickSpacing, k.hooks]));
  async function priceEth(token, r) {
    if (r.phase === POOL_CREATED) {
      const m = new ethers.Contract(poolManager, ["function extsload(bytes32 slot) view returns (bytes32)"], provider);
      const slot = BigInt(ethers.keccak256(coder.encode(["bytes32", "uint256"], [poolId(token, r.pool), 6n])));
      const P = BigInt(await again(() => m.extsload(ethers.toBeHex(slot, 32)))) & ((1n << 160n) - 1n);
      return P ? 1 / (Number(P) / 2 ** 96) ** 2 : null;
    }
    const [qr, tr] = await again(() => new ethers.Contract(r.curve, CURVE, provider).getReserves());
    return Number(ethers.formatEther(qr)) / Number(ethers.formatUnits(tr, 18));
  }

  // ---------- buy & burn ----------
  function buildTx(token, r, value, min) {
    if (r.phase === POOL_CREATED) {
      const key = [ZERO, token, r.pool.fee, r.pool.tickSpacing, r.pool.hooks];
      const swap = coder.encode(["tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)"], [[key, true, value, min, "0x"]]);
      // V4_SWAP: SWAP_EXACT_IN_SINGLE, SETTLE_ALL (pay ETH), TAKE (every token bought to 0x…dEaD)
      const input = coder.encode(["bytes", "bytes[]"], ["0x060c0e", [swap, coder.encode(["address", "uint256"], [ZERO, value]), coder.encode(["address", "address", "uint256"], [token, DEAD, 0n])]]);
      return { to: router, value, data: ROUTER_IF.encodeFunctionData("execute", ["0x10", [input], Math.floor(Date.now() / 1000) + 600]) };
    }
    return { to: r.curve, value, data: CURVE.encodeFunctionData("buy", [value, min, DEAD]) };
  }
  /** Runs the transaction on the latest block without sending it; returns how many tokens reached 0x…dEaD. */
  async function simulate(from, tx, token) {
    const call = { from, to: tx.to, data: tx.data, value: "0x" + tx.value.toString(16) };
    // a local test chain (Hardhat, chain 31337) has no eth_simulateV1: run the real transaction inside a snapshot and roll it back
    const c = chainId === 31337 ? await simulateLocal(call, tx.value) : (await again(() => provider.send("eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: { [from]: { balance: "0x" + (tx.value + 10n ** 18n).toString(16) } }, calls: [call] }] }, "latest"]), 3))?.[0]?.calls?.[0];
    if (!c || c.status !== "0x1") throw bad("The swap would fail right now" + (c?.error?.message ? ": " + String(c.error.message).slice(0, 160) : "."));
    let out = 0n;
    for (const g of c.logs || []) if (lc(g.address) === lc(token) && g.topics[0] === TRANSFER && lc(g.topics[2]).endsWith(DEAD.slice(2).toLowerCase())) out += BigInt(g.data);
    if (!out) throw bad("The simulation sent no tokens to 0x…dEaD, so nothing would burn.");
    return { out, gas: BigInt(c.gasUsed) };
  }
  async function simulateLocal(call, value) {
    const snap = await provider.send("evm_snapshot", []);
    try {
      await provider.send("hardhat_setBalance", [call.from, "0x" + (value + 10n ** 18n).toString(16)]);
      await provider.send("hardhat_impersonateAccount", [call.from]);
      const hash = await provider.send("eth_sendTransaction", [{ ...call, gas: "0x1c9c380" }]);
      const rc = await provider.send("eth_getTransactionReceipt", [hash]);
      return { status: rc?.status === "0x1" ? "0x1" : "0x0", logs: rc?.logs || [], gasUsed: rc?.gasUsed || "0x0", error: rc?.status === "0x1" ? null : { message: "reverted" } };
    } catch (e) { return { status: "0x0", logs: [], gasUsed: "0x0", error: { message: e.shortMessage || e.message } }; }
    finally { await provider.send("evm_revert", [snap]).catch(() => {}); }
  }
  async function quote(usdRaw, wallet) {
    const { ca, symbol } = config(); if (!ca) throw bad("Post the CA first.");
    const usd = Number(String(usdRaw ?? "").replace(/[$,\s]/g, ""));
    if (!(usd > 0)) throw bad("Enter an amount in dollars.");
    if (usd > maxUsd) throw bad(`At most $${maxUsd} per buy & burn.`);
    const from = isAddr(wallet) ? ethers.getAddress(wallet) : "0x00000000000000000000000000000000000AbC01";
    const r = await routeOf(ca); if (!r) throw bad("This CA has no pool or curve to buy from.");
    if (r.phase !== 0 && r.phase !== POOL_CREATED) throw bad(`$${symbol} is moving from the curve to its pool right now. Try again in a minute.`, 409);
    const price = await ethUsd(), value = ethers.parseEther((usd / price).toFixed(18));
    const { out } = await simulate(from, buildTx(ca, r, value, 0n), ca);
    const min = (out * (10_000n - SLIPPAGE_BPS)) / 10_000n, tx = buildTx(ca, r, value, min);
    const { gas } = await simulate(from, tx, ca);
    return { usd, ethUsd: price, eth: Number(ethers.formatEther(value)), tokens: Number(ethers.formatUnits(out, 18)), minTokens: Number(ethers.formatUnits(min, 18)), symbol,
      path: r.kind === "midgard" ? "Midgard pool (Uniswap v4)" : r.phase === POOL_CREATED ? "Pons pool (Uniswap v4)" : "Pons curve",
      tx: { to: tx.to, value: "0x" + tx.value.toString(16), data: tx.data, gas: "0x" + ((gas * 13n) / 10n + 20_000n).toString(16) } };
  }
  /** The dev burn: every token the wallet holds, sent to 0x…dEaD with a plain ERC-20 transfer. */
  async function devBurnTx(wallet) {
    const { ca, symbol } = config(); if (!ca) throw bad("Post the CA first.");
    if (!isAddr(wallet)) throw bad("Connect a wallet first.");
    const bal = await again(() => new ethers.Contract(ca, ERC20, provider).balanceOf(wallet));
    if (!bal) throw bad(`This wallet holds 0 $${symbol}. On Pons the whole supply starts in the bonding curve, so the deployer only holds tokens if the launch had a dev buy. There is no dev bag to burn: use Buy back & burn instead.`);
    const data = ERC20_IF.encodeFunctionData("transfer", [DEAD, bal]);
    // gas from the server (+30%): some wallets fail their own estimate on Robinhood Chain
    let gas; try { gas = "0x" + (((await provider.estimateGas({ from: wallet, to: ca, data })) * 13n) / 10n).toString(16); } catch {}
    return { symbol, amount: ethers.formatUnits(bal, 18), tx: { to: ca, value: "0x0", data, ...(gas ? { gas } : {}) } };
  }

  // ---------- burn log ----------
  const burns = () => read("burns.json", []);
  async function recordBurn(hash) {
    const { ca, symbol } = config(); if (!ca) throw bad("The CA is not set yet.");
    hash = lc(String(hash || "").trim()); if (!/^0x[0-9a-f]{64}$/.test(hash)) throw bad("That is not a transaction hash.");
    const have = burns().find((b) => b.tx === hash); if (have) return have;
    let rc = null;
    for (let i = 0; i < 10 && !rc; i++) { rc = await provider.getTransactionReceipt(hash).catch(() => null); if (!rc) await new Promise((s) => setTimeout(s, 2500)); }
    if (!rc) throw bad("Transaction not found yet. Try again in a few seconds.", 404);
    if (rc.status !== 1) throw bad("That transaction failed on chain.");
    let amount = 0n;
    for (const g of rc.logs) {
      if (lc(g.address) !== lc(ca) || g.topics[0] !== TRANSFER || g.topics.length !== 3) continue;
      const to = "0x" + g.topics[2].slice(26).toLowerCase(); if (to === lc(DEAD) || to === ZERO) amount += BigInt(g.data);
    }
    if (!amount) throw bad(`No $${symbol} went to 0x…dEaD in that transaction.`);
    const [tx, block, r] = await Promise.all([again(() => provider.getTransaction(hash)), again(() => provider.getBlock(rc.blockNumber)), routeOf(ca).catch(() => null)]);
    const from = lc(tx.from), paid = tx.value || 0n;
    const kind = paid > 0n && (lc(tx.to) === lc(router) || lc(tx.to) === lc(r?.curve)) ? "buyback" : (await owners()).includes(from) || r?.devWallets?.includes(from) ? "dev" : "burn";
    const price = kind === "buyback" ? await ethUsd().catch(() => null) : null;
    const rec = { tx: hash, kind, wallet: from, amount: ethers.formatUnits(amount, 18), eth: kind === "buyback" ? ethers.formatEther(paid) : null,
      usd: price ? +(Number(ethers.formatEther(paid)) * price).toFixed(2) : null, block: rc.blockNumber, t: new Date(Number(block?.timestamp || 0) * 1000 || Date.now()).toISOString() };
    const list = burns().filter((b) => b.tx !== hash); list.push(rec); list.sort((a, b) => b.block - a.block); write("burns.json", list.slice(0, 1000)); cache = null;
    return rec;
  }

  // ---------- what the site shows ----------
  let cache = null;
  async function publicView() {
    if (cache && Date.now() - cache.at < 20_000) return cache.v;
    const { ca, symbol } = config(); let v = { live: false, symbol };
    if (ca) {
      const erc = new ethers.Contract(ca, ERC20, provider), r = await routeOf(ca).catch(() => null);
      const [supply, dead, zero, pe, eu] = await Promise.all([again(() => erc.totalSupply()).catch(() => null), again(() => erc.balanceOf(DEAD)).catch(() => null),
        again(() => erc.balanceOf(ZERO)).catch(() => 0n), r ? priceEth(ca, r).catch(() => null) : null, ethUsd().catch(() => null)]);
      const f = (x) => (x == null ? null : Number(ethers.formatUnits(x, 18)));
      const burned = dead == null ? null : f(dead) + f(zero || 0n), total = supply == null ? null : f(supply) + f(zero || 0n);
      const all = burns(), buys = all.filter((b) => b.kind === "buyback"), devs = all.filter((b) => b.kind === "dev"), sum = (xs, k) => xs.reduce((a, b) => a + Number(b[k] || 0), 0);
      v = { live: true, ca, symbol, route: r?.kind || null, buy: r?.kind === "pons" ? `https://ponsfamily.com/launchpad/${ca}` : null, explorer: `${explorer}/token/${ca}`,
        priceUsd: pe && eu ? pe * eu : null, totalSupply: total, burned, burnedPct: burned != null && total ? (burned / total) * 100 : null,
        totals: { buybacks: buys.length, buybackUsd: +sum(buys, "usd").toFixed(2), buybackEth: +sum(buys, "eth").toFixed(6), buybackTokens: sum(buys, "amount"), devTokens: sum(devs, "amount"), burns: all.length },
        burns: all.slice(0, 20) };
    }
    cache = { at: Date.now(), v }; return v;
  }

  const claimable = () => !read("panel.json", null)?.owner && !configuredOwners().length;
  return { panelKey, claim, claimable, config, routeOf, owners, isOwner, setCa, ethUsd, quote, devBurnTx, recordBurn, publicView, buildTx, provider, chainId };
}
