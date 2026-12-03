// Test setup on a local Robinhood Chain fork (HH_FORK=1 npx hardhat node --port 8599):
// gives the test user real USDG (storage slot write), deploys an 18-decimal test token to stand in for $SHIKI and mints a
// Silver-tier bag. Prints JSON with the addresses. Never touches mainnet.
const { ethers } = require("ethers");
const RPC = process.env.FORK || "http://127.0.0.1:8599";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
(async () => {
  const p = new ethers.JsonRpcProvider(RPC);
  const [admin, user] = await Promise.all([p.getSigner(0), p.getSigner(1)]);
  const ua = await user.getAddress();
  const erc = new ethers.Contract(USDG, ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"], p);
  const want = 1000n * 10n ** 6n;
  // local chain (HH_CHAIN=4663): no real USDG there, so put the 6-decimal test token's code at the USDG address
  if ((await p.getCode(USDG)) === "0x") {
    const t = require("../artifacts/contracts/TestUSD.sol/TestUSD.json");
    await p.send("hardhat_setCode", [USDG, t.deployedBytecode]);
    const usd = new ethers.Contract(USDG, t.abi, admin);
    await (await usd.mint(ua, want)).wait();
    const tok = await new ethers.ContractFactory(t.abi, t.bytecode, admin).deploy(); await tok.waitForDeployment();
    await (await tok.mint(ua, 1_200_000n * 10n ** 18n)).wait();
    console.log(JSON.stringify({ user: ua, admin: await admin.getAddress(), usdgSlot: "local", usdg: (await erc.balanceOf(ua)).toString(), token: await tok.getAddress() }));
    return;
  }
  let slotFound = null;
  // find the balanceOf mapping slot (solidity layout: keccak(addr . slot)), also try the ERC-7201 style proxies' common slots
  const cands = [...Array(60).keys()].map((i) => BigInt(i));
  for (const s of cands) {
    const key = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [ua, s]));
    const old = await p.send("eth_getStorageAt", [USDG, key, "latest"]);
    await p.send("hardhat_setStorageAt", [USDG, key, ethers.toBeHex(want, 32)]);
    if ((await erc.balanceOf(ua)) === want) { slotFound = s; break; }
    await p.send("hardhat_setStorageAt", [USDG, key, old]);
  }
  if (slotFound == null) throw new Error("could not find the USDG balance slot");
  const art = require("../artifacts/contracts/TestUSD.sol/TestUSD.json");
  const tok = await new ethers.ContractFactory(art.abi, art.bytecode, admin).deploy();
  await tok.waitForDeployment();
  await (await tok.mint(ua, 1_200_000n * 10n ** 18n)).wait();
  console.log(JSON.stringify({ user: ua, admin: await admin.getAddress(), usdgSlot: String(slotFound), usdg: (await erc.balanceOf(ua)).toString(), token: await tok.getAddress() }));
})().catch((e) => { console.error(e.message); process.exit(1); });
