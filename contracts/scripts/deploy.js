// Deploys ShikigamiVault from the command line (the owner panel does the same from a browser wallet).
//   cd contracts && DEPLOYER_KEY=… SETTLER=<settler address> TREASURY=0x… BUYBACK=0x… [ADMIN=0x…] [BPS=3000] [CAP=5] \
//     npx hardhat run scripts/deploy.js --network robinhood
// SETTLER is the settler's address (site-data/settler.addr on the server). ADMIN defaults to the deployer.
// The admin can propose new treasury/buyback wallets (proposeWallets/acceptWallets) and a new node (proposeNode/acceptNode);
// both take effect only after a 2-day delay. Nobody can withdraw user balances.
// Constructor arguments are unchanged; after changing the contract, regenerate site/vault-artifact.json (abi + bytecode)
// so the owner panel deploys the same bytecode the server checks in saveVault.
const { ethers } = require("hardhat");
async function main() {
  const [me] = await ethers.getSigners();
  const token = process.env.TOKEN || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
  const admin = process.env.ADMIN || me.address, node = process.env.SETTLER, treasury = process.env.TREASURY, buyback = process.env.BUYBACK;
  for (const [k, v] of Object.entries({ SETTLER: node, TREASURY: treasury, BUYBACK: buyback })) if (!ethers.isAddress(v || "")) throw new Error(`set ${k} to an address`);
  const bps = Number(process.env.BPS || 3000), cap = ethers.parseUnits(process.env.CAP || "5", 6);
  const v = await (await ethers.getContractFactory("ShikigamiVault")).deploy(token, admin, node, treasury, buyback, bps, cap);
  await v.waitForDeployment();
  const rc = await v.deploymentTransaction().wait();
  console.log(`ShikigamiVault ${await v.getAddress()} · token ${token} · admin ${admin} · node ${node} · treasury ${treasury} (${bps / 100}%) · buyback ${buyback} · cap ${process.env.CAP || "5"} USDG/day · block ${rc.blockNumber}`);
  console.log(`node env: SHIKI_VAULT=${await v.getAddress()} SHIKI_VAULT_FROM=${rc.blockNumber} SHIKI_DAILY_CAP=${process.env.CAP || "5"}`);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
