// Watches an ShikigamiVault on chain, once per event, after N confirmations:
//   Deposit          credits the account's vault balance
//   RefundRequested  freezes the account (no new sessions), wakes the settler (ledger meta settle:wake) and calls
//                    onRefundRequest(account) so the node closes its open sessions and their charges become settleable
//   Refund           takes the refunded amount out of the balance
// Plain JSON-RPC (eth_blockNumber, eth_getLogs), no web3 library.
// keccak256("Deposit(bytes20,address,uint256)"), checked against the compiled contract in contracts/test
export const DEPOSIT_TOPIC = "0x6c362c23daa171c50a02f9217f2c1a49915ed78f671d2114ecb1896fc7462fa1";
export const REFUND_REQ_TOPIC = "0x786435609a12d888f5c81b62ead46eb4b22e5f27ccd77984308509a103c9065c";
export const REFUND_TOPIC = "0x5061a815feb721f3e10f436e28b5bbc2e9702a122d42dc525cffb5736495e3b1";

export function watchDeposits({ ledger, rpc, vault, from = 0, confirmations = 3, every = 15_000, chunk = 2_000, onRefundRequest = () => {}, log = () => {} }) {
  let id = 0, timer = null, stopped = false;
  const call = async (method, params) => {
    const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(20_000) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
  const key = `vault:${vault.toLowerCase()}:next`;

  async function scan() {
    const head = parseInt(await call("eth_blockNumber", []), 16) - confirmations;
    let next = Number(ledger.meta(key) ?? from);
    let credited = 0;
    while (next <= head) {
      const to = Math.min(head, next + chunk - 1);
      const logs = await call("eth_getLogs", [{ address: vault, topics: [[DEPOSIT_TOPIC, REFUND_REQ_TOPIC, REFUND_TOPIC]], fromBlock: "0x" + next.toString(16), toBlock: "0x" + to.toString(16) }]);
      for (const l of logs) {
        if (l.removed) continue;
        const account = "0x" + l.topics[1].slice(2, 42);           // bytes20 indexed: left-aligned in the topic
        const sender = "0x" + l.topics[2].slice(26);
        const amount = BigInt(l.data.slice(0, 66));
        const id = `${l.transactionHash}:${parseInt(l.logIndex, 16)}`, tx = l.transactionHash;
        if (l.topics[0] === DEPOSIT_TOPIC) {
          const ok = ledger.deposit({ id, account, sender, amount, tx, block: parseInt(l.blockNumber, 16) });
          if (ok) { credited++; log(`deposit ${amount} to ${account.slice(0, 10)} tx ${tx.slice(0, 12)}`); }
        } else if (l.topics[0] === REFUND_REQ_TOPIC) {
          if (ledger.refundRequested({ id, account, tx })) { log(`refund requested by ${account.slice(0, 10)}: account frozen, settling`); Promise.resolve().then(() => onRefundRequest(account)).catch((e) => log(`closing sessions of ${account.slice(0, 10)}: ${e.message}`)); }
        } else if (l.topics[0] === REFUND_TOPIC) {
          if (ledger.refunded({ id, account, amount, tx })) log(`refund ${amount} to ${account.slice(0, 10)} tx ${tx.slice(0, 12)}`);
        }
      }
      next = to + 1;
      ledger.setMeta(key, next);
    }
    return credited;
  }
  async function loop() {
    if (stopped) return;
    try { await scan(); } catch (e) { log("deposit watcher: " + e.message); }
    if (!stopped) { timer = setTimeout(loop, every); timer.unref?.(); }
  }
  return { scan, start() { loop(); return this; }, stop() { stopped = true; clearTimeout(timer); } };
}
