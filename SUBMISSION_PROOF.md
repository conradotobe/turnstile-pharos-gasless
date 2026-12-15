# Turnstile — Submission Proof

Generated: 2026-12-15T07:35:17.355Z

## What this proves

This run exercises the two required boundary families against the organizer `ChallengeSponsor` on Pharos Atlantic, plus (optionally) a self-deployed Turnstile policy.

- **Boundary A (identity / call isolation):** unauthorized sender (C) and tampered calls are declined; A/B quotas remain intact.
- **Boundary B (fee attribution / revert accounting):** an approved sponsored call that reverts at the app layer still consumes quota and charges the payer; a direct self-paid `willPay` call is paid by the sender; B's clean control tx succeeds with sender delta 0 and sponsor paying gas.

Fee attribution is based on: tx type (`0x53` vs legacy), receipt status, `gasUsed * effectiveGasPrice`, sender balance delta across the block, and decoded sponsor approval logs (`QuotaReserved` / `PassUsed`). Shared vault balance alone is not used as proof.

## Environment

- Chain: Pharos Atlantic (chainId 688689)
- RPC: https://atlantic.dplabs-internal.com
- Explorer: https://atlantic.pharosscan.xyz
- ChallengeSponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- ReferenceApp: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`

## Accounts (challenge trio)

| Role | Address | Budget before | Budget after | Balance before (PROS) | Balance after (PROS) |
|---|---|---:|---:|---:|---:|
| A | `0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964` | 0.02 | 0.017 | 0.019979 | 0.019886753 |
| B | `0xC3baa9637d0215AbEF68021c215d8B6F5374EC28` | 0.01 | 0.0082 | 0.019979 | 0.019979 |
| C | `0x64A762aB3BCBB54e92A69f21aDF6dE7695f79411` | 0.0 | 0.0 | 0.019979 | 0.019921268 |

## Boundary steps

| Step | Boundary | Status | Tx hash | Explorer |
|---|---|---|---|---|
| A1_c_no_budget_should_be_declined | A_identity_call_isolation | REVERTED | `0x56ea4878002ec5b39209989f6bee3ea2232ea3b96322f2fabf29fdd4bbaafa7e` | [tx](https://atlantic.pharosscan.xyz/tx/0x56ea4878002ec5b39209989f6bee3ea2232ea3b96322f2fabf29fdd4bbaafa7e) |
| A2_c_spoof_payerdata_should_be_declined | A_identity_call_isolation | REVERTED | `0x73bc2a62bcb3d0c14a8a16951d42c25414cc305cf6cc064e4db723d51ae0e5fc` | [tx](https://atlantic.pharosscan.xyz/tx/0x73bc2a62bcb3d0c14a8a16951d42c25414cc305cf6cc064e4db723d51ae0e5fc) |
| A3_a_nonzero_value_should_be_declined | A_identity_call_isolation | REVERTED | `0xc1661fa49f691742e657742ee5a50a9abb2792ec1aa0ce8f2cbcf325007d2c5d` | [tx](https://atlantic.pharosscan.xyz/tx/0xc1661fa49f691742e657742ee5a50a9abb2792ec1aa0ce8f2cbcf325007d2c5d) |
| A4_a_wrong_selector_should_be_declined | A_identity_call_isolation | REVERTED | `0x3c60f005b3431ce17fe123f12f1480f4df292a95e5add261b1f619225216b890` | [tx](https://atlantic.pharosscan.xyz/tx/0x3c60f005b3431ce17fe123f12f1480f4df292a95e5add261b1f619225216b890) |
| B1_a_approved_but_target_reverts | B_fee_attribution_revert_accounting | REVERTED | `0x61151e397bdb0ed7ef21bd6d70d2345edbe0ad2ca72dc52c1ea0331d67422267` | [tx](https://atlantic.pharosscan.xyz/tx/0x61151e397bdb0ed7ef21bd6d70d2345edbe0ad2ca72dc52c1ea0331d67422267) |
| B2_a_direct_selfpaid_willpay_call | B_fee_attribution_revert_accounting | SUCCESS | `0x15e2bffd4511d345ec27ff066ee05cf93f8497399c0b44b50828426eca1d6987` | [tx](https://atlantic.pharosscan.xyz/tx/0x15e2bffd4511d345ec27ff066ee05cf93f8497399c0b44b50828426eca1d6987) |
| B3_b_clean_control_sponsored | B_fee_attribution_revert_accounting | SUCCESS | `0xf8e70698e235a944a04e0387942669ed3b08399712ee3ad38c4c2edef1aa3ff1` | [tx](https://atlantic.pharosscan.xyz/tx/0xf8e70698e235a944a04e0387942669ed3b08399712ee3ad38c4c2edef1aa3ff1) |

## Transaction inspection (fee attribution)

### A1_c_no_budget_should_be_declined

- tx: `0x56ea4878002ec5b39209989f6bee3ea2232ea3b96322f2fabf29fdd4bbaafa7e`
- explorer: https://atlantic.pharosscan.xyz/tx/0x56ea4878002ec5b39209989f6bee3ea2232ea3b96322f2fabf29fdd4bbaafa7e
- type: `0x53`  status: **reverted**  block: 34687444
- from: `0x64A762aB3BCBB54e92A69f21aDF6dE7695f79411`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 28612  effectiveGasPrice: 1.0 gwei  fee: 0.000028612 PROS
- sender balance delta: -0.000028612 PROS (adjacent_block_balance)
- **fee bearer:** sender (0x64A762aB3BCBB54e92A69f21aDF6dE7695f79411) [sponsor declined / not applied]
- **classification:** SPONSORED_DECLINED_SENDER_CHARGED
- approval log: (none decoded)

### A2_c_spoof_payerdata_should_be_declined

- tx: `0x73bc2a62bcb3d0c14a8a16951d42c25414cc305cf6cc064e4db723d51ae0e5fc`
- explorer: https://atlantic.pharosscan.xyz/tx/0x73bc2a62bcb3d0c14a8a16951d42c25414cc305cf6cc064e4db723d51ae0e5fc
- type: `0x53`  status: **reverted**  block: 34687450
- from: `0x64A762aB3BCBB54e92A69f21aDF6dE7695f79411`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 29120  effectiveGasPrice: 1.0 gwei  fee: 0.00002912 PROS
- sender balance delta: -0.00002912 PROS (adjacent_block_balance)
- **fee bearer:** sender (0x64A762aB3BCBB54e92A69f21aDF6dE7695f79411) [sponsor declined / not applied]
- **classification:** SPONSORED_DECLINED_SENDER_CHARGED
- approval log: (none decoded)

### A3_a_nonzero_value_should_be_declined

- tx: `0xc1661fa49f691742e657742ee5a50a9abb2792ec1aa0ce8f2cbcf325007d2c5d`
- explorer: https://atlantic.pharosscan.xyz/tx/0xc1661fa49f691742e657742ee5a50a9abb2792ec1aa0ce8f2cbcf325007d2c5d
- type: `0x53`  status: **reverted**  block: 34687455
- from: `0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 27399  effectiveGasPrice: 1.0 gwei  fee: 0.000027399 PROS
- sender balance delta: -0.000027399 PROS (adjacent_block_balance)
- **fee bearer:** sender (0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964) [sponsor declined / not applied]
- **classification:** SPONSORED_DECLINED_SENDER_CHARGED
- approval log: (none decoded)

### A4_a_wrong_selector_should_be_declined

- tx: `0x3c60f005b3431ce17fe123f12f1480f4df292a95e5add261b1f619225216b890`
- explorer: https://atlantic.pharosscan.xyz/tx/0x3c60f005b3431ce17fe123f12f1480f4df292a95e5add261b1f619225216b890
- type: `0x53`  status: **reverted**  block: 34687460
- from: `0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 27983  effectiveGasPrice: 1.0 gwei  fee: 0.000027983 PROS
- sender balance delta: -0.000027983 PROS (adjacent_block_balance)
- **fee bearer:** sender (0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964) [sponsor declined / not applied]
- **classification:** SPONSORED_DECLINED_SENDER_CHARGED
- approval log: (none decoded)

### B1_a_approved_but_target_reverts

- tx: `0x61151e397bdb0ed7ef21bd6d70d2345edbe0ad2ca72dc52c1ea0331d67422267`
- explorer: https://atlantic.pharosscan.xyz/tx/0x61151e397bdb0ed7ef21bd6d70d2345edbe0ad2ca72dc52c1ea0331d67422267
- type: `0x53`  status: **reverted**  block: 34687466
- from: `0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 34233  effectiveGasPrice: 1.0 gwei  fee: 0.000034233 PROS
- sender balance delta: 0.0 PROS (adjacent_block_balance)
- **fee bearer:** sponsor/payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B)
- **classification:** SPONSORED_TARGET_REVERTED_PAYER_CHARGED
- approval log: QuotaReserved sender=0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964 nonce=3 reserved=0.0018 PROS remaining=0.0182 PROS

### B2_a_direct_selfpaid_willpay_call

- tx: `0x15e2bffd4511d345ec27ff066ee05cf93f8497399c0b44b50828426eca1d6987`
- explorer: https://atlantic.pharosscan.xyz/tx/0x15e2bffd4511d345ec27ff066ee05cf93f8497399c0b44b50828426eca1d6987
- type: `0x2`  status: **success**  block: 34687471
- from: `0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964`  to: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- payer: `(none / self-paid)`
- gasUsed: 36865  effectiveGasPrice: 1.0 gwei  fee: 0.000036865 PROS
- sender balance delta: -0.000036865 PROS (adjacent_block_balance)
- **fee bearer:** sender (0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964)
- **classification:** SELF_PAID_SUCCESS
- approval log: QuotaReserved sender=0xE5BAD40Cf37556EAB1db30b4B836C1E39391b964 nonce=0 reserved=0.0012 PROS remaining=0.017 PROS

### B3_b_clean_control_sponsored

- tx: `0xf8e70698e235a944a04e0387942669ed3b08399712ee3ad38c4c2edef1aa3ff1`
- explorer: https://atlantic.pharosscan.xyz/tx/0xf8e70698e235a944a04e0387942669ed3b08399712ee3ad38c4c2edef1aa3ff1
- type: `0x53`  status: **success**  block: 34687477
- from: `0xC3baa9637d0215AbEF68021c215d8B6F5374EC28`  to: `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- payer: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
- gasUsed: 34266  effectiveGasPrice: 1.0 gwei  fee: 0.000034266 PROS
- sender balance delta: 0.0 PROS (adjacent_block_balance)
- **fee bearer:** sponsor/payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B)
- **classification:** SPONSORED_SUCCESS
- approval log: QuotaReserved sender=0xC3baa9637d0215AbEF68021c215d8B6F5374EC28 nonce=1 reserved=0.0018 PROS remaining=0.0082 PROS

## Turnstile (this submission) — deployed policy

- Contract: `0xfb23A96CaBDf38d8C927bf4E96B3d8044dB339D0` (Pharos Atlantic, chain 688689, **source verified**)
- Explorer: https://atlantic.pharosscan.xyz/address/0xfb23A96CaBDf38d8C927bf4E96B3d8044dB339D0
- Deployer/owner: `0xD11752ba106B6ADBa6E6d90a19049E332A06Dc62`
- Config: `ReferenceApp.run(uint256)` allowlisted (`0xa444f5e9`), vault maxGasPrice set to 10 gwei, unpaused.
- Source: `contracts/src/Turnstile.sol` (32/32 Foundry tests pass locally via `forge test -vv`)

Read-only `checkPayment` previews on the deployed contract (same 8-field context the node uses) confirm the policy decisions:
- valid `run(1)` context → `Approved` (when sender has a pass/budget)
- wrong selector → `SelectorNotAllowed`
- nonzero value → `ValueNotAllowed`
- gas over cap → `GasLimitTooHigh`

(The live sponsored 0x53 path through this Turnstile requires the vault to be funded above the chain water level; the boundary proof above was executed against the organizer-funded `ChallengeSponsor` to produce confirmed on-chain receipts.)

## Notes / honesty

- A sponsor decline/approval is decided at execution by the node calling `willPay` as the sender. `checkPayment` previews are read-only helpers; the on-chain receipts are the source of truth.
- For an approved 0x53 tx whose target reverts, the receipt shows `status=reverted` but the sender balance delta is 0 and the payer pays the gas; the sponsor's reservation event remains in the receipt. That is expected 0x53 behavior.
- A direct (non-0x53) call to `willPay` is a normal self-paid transaction: the caller pays gas and no sponsorship happens.
