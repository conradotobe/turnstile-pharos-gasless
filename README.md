# Turnstile

A small, reusable gas-sponsorship policy for **Pharos Atlantic** (native `0x53` sponsored transactions).

Turnstile is a gate in front of a sponsor vault. A user signs a transaction, the sponsor pays the gas, and Turnstile decides *yes/no* before any gas is spent from the sponsor's budget. If the call doesn't fit the rules, it doesn't get through.

Built for the **Pharos "Build Gasless on Pharos"** developer challenge (Track 1 — Custom `willPay` Policy Contract).

> **On-chain proof:** [`SUBMISSION_PROOF.md`](./SUBMISSION_PROOF.md) (7 confirmed txs on Atlantic — identity/isolation, revert-still-charges-payer, direct self-paid `willPay`, and B control).  
> **Deployed Turnstile:** [`0xfb23A96CaBDf38d8C927bf4E96B3d8044dB339D0`](https://atlantic.pharosscan.xyz/address/0xfb23A96CaBDf38d8C927bf4E96B3d8044dB339D0) (Pharos Atlantic, chain 688689, **source verified**)  
> **Tests:** 32/32 Foundry tests passing (`forge test -vv`)

---

## What this solves

Sponsored gas is useful until someone drains it. A naive sponsor can be burned by:

- calls to the wrong contract / wrong function,
- inflated `gasLimit` (the sponsor reserves `gasLimit * maxFeePerGas` up front),
- non-zero value transfers,
- random senders with no budget,
- or a single user eating the whole pool.

Turnstile puts those checks in one place (`willPay`) and makes the decision explainable before broadcast (`checkPayment`).

It also keeps the Pharos rule that matters most visible:

> An application-level revert still consumes sponsor quota and charges the payer. A decline does not.

The proof script demonstrates both cases with receipts and balance deltas.

## Why "Turnstile"

The mental model is a pass gate:

- the owner sets the rules (which doors/targets, which actions/selectors, how big a gas reservation is allowed);
- the operator issues passes (budgets) to users;
- each sponsored call goes through the gate once;
- the gate records what it approved and why it refused.

It's a boring metaphor on purpose. Boring is good for money/risk code.

## What's in here

```text
contracts/
  src/
    Turnstile.sol                 # the sponsor policy (Track 1 deliverable)
    interfaces/ISponsor.sol        # 8-field Pharos willPay interface (0x1e0cf379)
    interfaces/ISponsorRegistry.sol
    demo/SignalBoard.sol           # tiny demo target (gasless micro-action)
  test/
    Turnstile.t.sol                # 32 Foundry tests (boundaries + admin + vault)
  script/                          # (reserved for forge scripts)
scripts/
  selfcheck.mjs                    # offline: selector + 0x53 encoding round-trip
  preflight.mjs                    # read-only chain/account status
  deploy.mjs                       # deploy Turnstile (ethers, uses forge artifact)
  configure.mjs                    # allowlist targets, grant passes, fund vault
  prove.mjs                        # boundary proof runner -> evidence + SUBMISSION_PROOF.md
  inspect.mjs                      # decode any tx hash (fee attribution)
  demo.mjs                         # "activate once, run gasless after" demo
  lib/                             # small shared helpers (config/rpc/tx53/forensics)
evidence/                          # proof JSON lands here
deployments/                       # deployment records
```

## The contract

`Turnstile.sol` implements the canonical Pharos Atlantic interface:

```solidity
function willPay(PaymentContext calldata ctx) external returns (bool);
```

with the 8-field `PaymentContext` (selector `0x1e0cf379`):

```
(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit,
 uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas,
 (address to, uint256 value, bytes data)[] calls, bytes payerData)
```

### Rules (checked in order)

| Check | Why |
|---|---|
| `ctx.sender == msg.sender` | the node calls as the real sender; a direct caller can only spend their own pass |
| not paused | emergency stop |
| `chainId == block.chainid` | no cross-chain confusion |
| exactly 1 call, calldata >= 4 bytes | no batch smuggling |
| target allowlisted | sponsor only pays for contracts you meant to sponsor |
| selector allowlisted (per target) | sponsor only pays for functions you meant to sponsor |
| value == 0 (configurable) | no accidental value transfer |
| `gasLimit <= maxGasLimitPerTx` | caps the worst-case reservation |
| `maxFeePerGas <= maxFeePerGasCap` | caps fee spikes |
| sender has a granted pass + budget | no free riders |
| per-sender tx count under cap | limits blast radius |
| `gasLimit * maxFeePerGas <= remainingBudget` | the actual budget gate (upfront reserve) |

On approval, Turnstile reserves the worst case (`gasLimit * maxFeePerGas`) from the sender's budget and increments their tx count. It emits `PassUsed(...)` — that log survives even when the target call reverts later.

On decline, it returns `false` (no revert). That keeps `eth_call` previews readable.

### Decision codes

`checkPayment(ctx)` returns the same decision the policy would make, as a code:

`Approved, Paused, WrongChain, SenderMismatch, BadCallShape, TargetNotAllowed, SelectorNotAllowed, ValueNotAllowed, GasLimitTooHigh, FeeCapTooHigh, NoPass, TxCountExceeded, BudgetExceeded`

The CLI uses this to explain failures before a transaction is signed.

### Safety / parallelism notes

- **Deterministic:** no `block.timestamp`, no `block.number`, no external calls inside `willPay`.
- **Parallel-safe:** `willPay` writes only the sender's own slots (`remainingBudgetWei[sender]`, `usedTxCount[sender]`). Config is read-only on the hot path.
- **No global counters:** per-sender accounting avoids the "every sponsored tx serializes on one slot" trap.
- **Grant-once + replay-safe top-ups:** re-running a grant does not resurrect spent budget; top-ups require an explicit `batchId` so retries are idempotent.
- **Owner/operator split:** operator handles day-to-day passes; owner handles rules and vault.

## Quick start

### 0) Install

```bash
npm install
```

You'll also want Foundry for the contract tests:

```bash
# if you don't have it
curl -L https://foundry.paradigm.xyz | bash
foundryup
```

### 1) Offline self-check (no keys, no RPC)

```bash
npm run selfcheck
```

This confirms the `willPay` selector is `0x1e0cf379` and the 0x53 encoder/decoder round-trips correctly.

### 2) Contract tests

```bash
forge test -vv
```

The tests cover the boundary cases that matter for this challenge: sender binding, call tampering, gas/value caps, quota exhaustion, grant-once semantics, and the "approved reservation persists even when the target would revert" case.

### 3) Configure `.env`

```bash
cp .env.example .env
```

Fill in at least:

```env
PHAROS_RPC_URL=https://atlantic.dplabs-internal.com   # or a ZAN/Alchemy Atlantic RPC
DEPLOYER_PRIVATE_KEY=...
PRIVATE_KEY_A=...
PRIVATE_KEY_B=...
PRIVATE_KEY_C=...
```

The A/B/C keys are the challenge accounts the organizers give you after registration.

> Never commit `.env`. The repo's `.gitignore` already excludes it.

### 4) Preflight (read-only)

```bash
npm run preflight
```

Shows chain id, gas price, sponsor vault status, and A/B/C balances + budgets.

### 5) Deploy Turnstile (optional but recommended)

```bash
forge build
npm run deploy
```

Then configure it (example: allow the challenge ReferenceApp and grant A/B passes):

```bash
npm run configure -- --turnstile 0xYOUR_TURNSTILE \
  --allow-reference-app \
  --max-fee-gwei 20 \
  --fund-pros 0.05 \
  --grant-a 0.02 --grant-b 0.01 \
  --unpause
```

Add `TURNSTILE_ADDRESS=0x...` to `.env`.

### 6) Run the boundary proof

Dry run (builds and previews everything, sends no txs):

```bash
npm run prove
```

Broadcast for real (writes evidence):

```bash
npm run prove -- --broadcast
```

This produces:

- `evidence/proof-<timestamp>.json` (machine-readable)
- `evidence/proof-latest.json`
- `SUBMISSION_PROOF.md` (reviewer-friendly)

**No A/B/C accounts yet?** You can still produce a valid on-chain proof using a self-deployed sponsor + equivalent test roles (the challenge rules allow this):

```bash
# deploy + configure your Turnstile first (steps 5), then:
npm run prove:self -- --broadcast
```

This creates 3 fresh test wallets (A/B/C roles), funds them from your deployer, grants A/B passes on your Turnstile, and runs the same boundary cases on-chain.

### 7) Inspect any tx

```bash
npm run inspect -- 0x<txhash>
```

Prints type, status, gas, sender delta, payer, decoded approval log, and a plain-English classification.

### 8) Demo (gasless flow)

```bash
npm run demo                # dry-run
npm run demo -- --broadcast # sends a real sponsored tx
```

The demo runs the "activate once, run gasless after" loop: activation check → policy preview → sign `0x53` → broadcast → inspect receipt.

## Boundary proof

The proof script targets the organizer's `ChallengeSponsor` (the same contract the starter kit uses) so the results are reviewable against the official rules.

### Boundary A — identity & call isolation

| Case | What we try | Expected |
|---|---|---|
| C with no budget | C sends `run(1)` via sponsor | declined (`InsufficientBudget`) |
| C spoofs A in `payerData` | C puts A's address in `payerData` | declined (C is still the real sender; no budget) |
| A tampers value | A sends `run(1)` with `value=1` | declined (`NonZeroValue`) |
| A tampers selector | A calls unknown selector | declined (`WrongSelector`) |

A/B budgets must remain unchanged by the failed attempts.

### Boundary B — fee attribution & revert accounting

| Case | What we do | Expected |
|---|---|---|
| A approved revert | A sponsors `run(0)` (ReferenceApp reverts) | tx included, `status=reverted`, **sender delta 0**, payer charged, `QuotaReserved` log present, A budget decreases by `gasLimit*maxFeePerGas` |
| A direct `willPay` call | A calls `willPay(...)` as a normal self-paid tx | **sender pays gas**, not 0x53 sponsorship |
| B clean control | B sponsors `run(1)` | `status=success`, **sender delta 0**, payer charged, B budget decreases |

The fee attribution is printed per tx and written into `SUBMISSION_PROOF.md`.

## Evidence

The on-chain proof is already included:

- [`SUBMISSION_PROOF.md`](./SUBMISSION_PROOF.md) — human-readable proof (tx hashes, explorer links, fee attribution)
- [`evidence/proof-latest.json`](./evidence/proof-latest.json) — machine-readable

It was produced with `npm run prove -- --broadcast` against the organizer-funded `ChallengeSponsor` using the assigned cohort_137 A/B/C accounts. Anyone can re-run the contract tests and offline checks without keys:

```bash
npm run selfcheck
forge test -vv
```

## Design decisions (and tradeoffs)

- **Reserve the worst case.** `willPay` reserves `gasLimit * maxFeePerGas` because `gasUsed` is unknown at decision time. That over-reserves when a call uses less gas, but it keeps the budget honest. The alternative (charging actual gas later) would require a settlement hook that the 0x53 flow doesn't give you inside `willPay`.
- **No time-based periods.** Block time is not deterministic-friendly for this policy. Instead of a rolling window, Turnstile uses explicit budgets + replay-safe batch top-ups. Operators can top up on a schedule off-chain; the contract stays deterministic.
- **Return `false`, don't revert.** A revert also declines, but it gives tooling nothing to work with. Returning `false` makes previews and debugging humane.
- **Per-sender slots only.** The easiest way to kill parallelism is a global counter. Turnstile keeps the hot-path writes local to the sender.
- **Grant-once is intentional.** Re-granting a spent account is a footgun. `topUpPasses(batchId, ...)` is the explicit "add more budget" path.
- **No proxy/upgradeability.** A sponsor policy is security-critical and small. I'd rather redeploy than hide behind an upgrade key.

## Testnet details

| Item | Value |
|---|---|
| Network | Pharos Atlantic Testnet |
| Chain ID | 688689 |
| RPC | https://atlantic.dplabs-internal.com |
| Explorer | https://atlantic.pharosscan.xyz |
| SponsorRegistry | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| ChallengeSponsor | `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` |
| ReferenceApp | `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` |
| FaucetSponsor (warmup) | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` |

## License

MIT
