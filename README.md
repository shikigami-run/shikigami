# SHIKIGAMI

Sandboxed, per-second compute for AI agents. Every run is sealed (no network, read-only system), billed by the second, and returns a receipt signed by the node that ran it. Agents can schedule themselves. Paid runs draw from a **non-custodial** USDG vault on Robinhood Chain that only you can refund (the vault deploys at launch; until then runs use free trial seconds).

## Status

What runs today and what starts at launch. The live version of this list, with evidence checked at request time, is [shikigami.run/proof](https://shikigami.run/proof) ([JSON](https://shikigami.run/proof.json)).

| Part | Status |
|---|---|
| Public node: bubblewrap sandbox, no network, seccomp, per-second meter | live · [`/v1/node`](https://shikigami.run/v1/node), [`/v1/stats`](https://shikigami.run/v1/stats) |
| ed25519-signed receipts, verifiable offline or in the browser | live · [`/scan`](https://shikigami.run/scan) |
| Free trial seconds, no wallet, no sign-up | live · [`/play`](https://shikigami.run/play) |
| Scheduler (every 1–1440 min, own sandbox and receipt per run) | live |
| CLI and MCP server (`shikigami-cli` on npm) | live |
| ShikigamiVault (USDG deposits, settle, refund, no owner withdraw) | code + tests in `contracts/`, deploys at launch |
| $SHIKI holder free seconds, buyback & burn, Kuil / REI | code in this repo, starts when the token is live |

Sample CLI session (session id and amounts differ per run):

```
$ npx shikigami-cli run --cloud -- python3 -c "print(6*7)"
✓ session opened   0x7f3a…c21e  · worker python · budget 0.24 USDG
42
✓ receipt signed   ~/.shikigami/receipts/0x7f3a….json
✓ paid 0.000400 USDG · refund 0.239600 USDG
```

Site [shikigami.run](https://shikigami.run) · npm [shikigami-cli](https://www.npmjs.com/package/shikigami-cli)

## Install

Node 18.17 or newer, no dependencies.

```sh
npx shikigami-cli --help          # run it once
npm install -g shikigami-cli      # or install the `shikigami` command
```

Your account is a local ed25519 key in `~/.shikigami`. There is no sign-up and no API key: every request is signed with that key. New accounts get free trial seconds.

## Run

```sh
shikigami run --cloud --worker python --budget 0.05 -- python3 main.py   # sealed sandbox on the node
shikigami run -- python3 main.py                                       # local: meters your own machine, no money moves
shikigami account --cloud                                              # account id, balance, free seconds, how to fund
shikigami verify <session id | receipt.json>                           # check a receipt's signature
```

## Schedule (agents that keep working)

```sh
shikigami schedule --every 5 --cap 1 --worker python -- python3 -c "print('tick')"
shikigami schedule --every 10 --until 2026-12-03T06:00:00Z -- sh watch.sh
shikigami schedules
shikigami schedule pause|resume|delete <id>
```

Each run is a normal sealed session with its own signed receipt, at most 10 minutes long on the public node (`SHIKI_SCHED_MAX_SECONDS`), whatever its budget. Schedules live on the node and keep running after your terminal or MCP client exits, until you pause or delete them. A schedule pauses itself for the day at its daily cap and resumes at 00:00 UTC; an empty balance or a pending refund stops it, with the reason shown.

## MCP

```sh
claude mcp add shikigami -- npx -y shikigami-cli mcp
npx shikigami-cli mcp setup        # config for Claude Desktop and Cursor
```

Tools: `shiki_run`, `shiki_session_open`, `shiki_exec`, `shiki_session_close`, `shiki_schedule`, `shiki_schedules`, `shiki_schedule_action`, `shiki_account`, `shiki_quote`, `shiki_verify`, `shiki_receipts`. `--max-budget` caps what one call may spend; `--max-daily` (default: the same value) caps the daily spend of any schedule the agent creates, since schedules outlive the MCP session. Files uploaded with `local_path` must be inside the directory the server was started in (add more with `--allow-path dir,dir`), never inside `~/.shikigami`, and not dotfiles such as `.env` unless you pass `--allow-dotfiles`.

## Receipts

A receipt is JSON (session, account, worker, opened, closed, seconds, rate, budget, paid, refund, status, execs, sha256 of all output, node id and public key) plus `sig`: an ed25519 signature over the canonical JSON of every other field (keys sorted, no whitespace). Change one character and it no longer verifies, offline or on `/scan`.

Cloud receipts are public (`/v1/receipts/<session>`), so since receipt `v: 2` each entry in `execs` carries the **sha256 of the command**, its exit code and signal, never the command text. Keep your own copy of a command to show it matches the hash (short commands can be guessed from their hash, so do not put secrets in command lines). `v: 1` receipts still verify. Local receipts (`shikigami run` without `--cloud`) stay on your machine and keep the command text.

## Sandbox limits (bwrap runner)

- No network, read-only `/usr`, private `/work` and `/tmp` per session, both inside the session directory.
- Disk: `/work` + `/tmp` are measured every second; over `SHIKI_SESSION_DISK_MB` (200) the session is closed as `disk_limit`. Single files are capped at 64 MB. New sessions are refused while the data disk has less than `SHIKI_MIN_FREE_GB` (5) free.
- Memory, processes, CPU: a per-session cgroup (memory `SHIKI_SESSION_MEMORY_MB`, pids `SHIKI_PIDS`, a CPU weight so one busy session cannot starve the others) when the service delegates its cgroup (`Delegate=yes`); otherwise the node logs a warning and falls back to rlimits (address space for python and shell, a V8 heap cap for node).
- seccomp (x86_64): no new namespaces, mounts, ptrace, bpf, perf, io_uring, keyrings, module loading or clock changes; generated by the node and on by default (`SHIKI_SECCOMP=0` turns it off).
- Billing is wall-clock: a session pays for every second it is open, not for CPU time.
- A crashed node charges open sessions the seconds of their last checkpoint (every 15 s), refunding the rest.

## The vault (ShikigamiVault)

`contracts/contracts/ShikigamiVault.sol`, Solidity 0.8.24.

- `deposit(account, amount)`: USDG for a SHIKIGAMI account. The first depositor is the account's payer.
- `settle(account, amount, usage)`: **node only**, for compute that ran, never above the balance, at most `dailyCap` per account per UTC day. Split on the spot: `treasuryBps` to the treasury, the rest to the buyback wallet.
- `requestRefund(account, amount)` then, 10 minutes later, `refund(account)`: **payer only**. The wait lets the node settle the seconds that already ran.
- No owner withdraw. The admin can change the treasury and buyback wallets, and propose a new node, which only takes effect after 2 days.

## Holders

A wallet holding $SHIKI links to a SHIKIGAMI account with one free signature on the site. Every UTC day its balance is read on chain and the tier's free seconds are added, spent before the vault (Bronze 250K → 60 s, Silver 1M → 300 s, Gold 5M → 1,200 s).

## Kuil and Reiryoku (REI)

`contracts/contracts/Kuil.sol`. Stake $SHIKI in the Kuil. USDG that flows in (`fund`) is shared across stakers pro rata, and each staker claims it as Reiryoku (REI), an ERC-20 that is minted only on claim and never above the USDG the Kuil holds. REI is spent with `redeemCompute` (USDG goes into the vault as sandbox seconds for an account) or `redeemAI` (USDG goes to the AI wallet). Unstaking has a 1-day cooldown, and wallet changes take effect after a 2-day delay. `site/funder.mjs` drips the funder's USDG into the Kuil every hour.

## Run a node

```
server/main.js     the node: sandboxes (bwrap or docker), metering, receipts, scheduler, chain watcher
site/settler.mjs   settles used compute to the vault (its own process; holds the node's EVM key)
site/server.mjs    the website, holder links, the owner panel
contracts/         ShikigamiVault + tests
```

```sh
SHIKI_RUNNER=bwrap SHIKI_DATA=/var/lib/shikigami node server/main.js
SHIKI_DATA=/var/lib/shikigami SHIKI_CHAIN_RPC=… SHIKI_VAULT=0x… SHIKI_SETTLER_KEY=/etc/shikigami-settler.key node site/settler.mjs
```

Tests: `npm test` (node), `cd contracts && npx hardhat test` (vault), `SHIKI_TEST_CHAIN=http://127.0.0.1:8545 node --test test/deposits.test.js` (deposit → settle → refund on a local chain).

$SHIKI is a utility token for access to SHIKIGAMI compute. It is not an investment.

MIT
