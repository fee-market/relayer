/**
 * Offline tests for /switch (changing plan in one transaction), against a mock JSON-RPC node holding a tiny registry, a
 * token and a FeeMarketAgreements contract:
 *   - the batch is exactly [approve?, accept?, switchPlan], by the subscription's owner, between two of this sponsor's plans
 *   - the amount the new subscription starts with fits the new plan, and only the difference has to be payable
 *   - the sponsor agreement, when one is required, is accepted for the NEW plan
 *   - one account gets a bounded number of switches a day
 *   npm run test:switch
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, pad, parseAbi, toHex, type Address, type Hex } from "viem";

const AGREEMENTS = "0x00000000000000000000000000000000000a9ee5" as Address;
const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as Address;
const DAI = "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063" as Address;
const HASH = ("0x" + "2e".repeat(32)) as Hex;
const SIGNATURE = ("0x" + "ab".repeat(65)) as Hex;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

type Sub = { planId: bigint; user: Address; balance: bigint; txns: bigint; expiry: bigint };
type PlanRow = { sponsorId: bigint; model: number; token: Address; price: bigint; quota: bigint; period: bigint; active: boolean };
const chain = {
  subs: new Map<bigint, Sub>(),
  plans: new Map<bigint, PlanRow>(),
  ended: new Set<bigint>(),
  /** What a time plan has earned and not yet collected: the quote is the balance less this. */
  pendingEarned: new Map<bigint, bigint>(),
  quoteSupported: true,
  agreementVersion: 0n,
  tokenBalance: 0n,
  allowance: 0n,
};
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);

// Nothing from a real .env may leak in: with RPC_URLS set there, the client becomes a fallback over this mock AND the real
// providers, so a non-revert error from the mock is retried on a live chain.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.RPC_URLS = "";
process.env.CHAIN_ID = "137";
process.env.RELAYER_PRIVATE_KEY ??= "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
process.env.DELEGATION_MANAGER ??= "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";
process.env.DELEGATOR_IMPLEMENTATION ??= "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";
process.env.FEE_MARKET_REGISTRY ??= "0x5bD3b17ee63438C5F6f5B98147E90d1b23DeFE71";
process.env.REDEEMER_RESTRICTION_ENFORCER ??= "0x3003D00cCe2aaE4D9eF74Cd6aFDB478A382BF267";
process.env.FEE_MARKET_AGREEMENTS = AGREEMENTS;
process.env.SPONSOR_ID = "1";
process.env.READ_CACHE_MS = "0"; // the mock chain changes between cases

const { feeMarketRegistryAbi } = await import("../src/generated/feeMarketRegistryAbi.js");
const { feeMarketAgreementsAbi } = await import("../src/abi.js");
const REGISTRY = process.env.FEE_MARKET_REGISTRY!.toLowerCase();

const node = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [{ to: string; data: Hex }] };
    const reply = (o: object) => res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, ...o }));
    if (method === "eth_chainId") return reply({ result: "0x89" });
    if (method !== "eth_call") return reply({ error: { code: -32601, message: `unmocked ${method}` } });
    const { to, data } = params[0];
    try {
      if (to.toLowerCase() === REGISTRY) {
        const { functionName, args } = decodeFunctionData({ abi: feeMarketRegistryAbi, data });
        const subId = args?.[0] as bigint;
        if (functionName === "subscriptions") {
          const s = chain.subs.get(subId) ?? { planId: 0n, user: ZERO, balance: 0n, txns: 0n, expiry: 0n };
          return reply({ result: encodeFunctionResult({ abi: feeMarketRegistryAbi, functionName: "subscriptions", result: [s.planId, s.user, s.balance, s.txns, s.expiry] }) });
        }
        if (functionName === "plans") {
          const p = chain.plans.get(subId) ?? { sponsorId: 0n, model: 0, token: ZERO, price: 0n, quota: 0n, period: 0n, active: false };
          return reply({ result: encodeFunctionResult({ abi: feeMarketRegistryAbi, functionName: "plans", result: [p.sponsorId, p.model, p.token, p.price, p.quota, p.period, ("0x" + "00".repeat(32)) as Hex, p.active] }) });
        }
        if (functionName === "subscriptionEnded") {
          return reply({ result: encodeFunctionResult({ abi: feeMarketRegistryAbi, functionName: "subscriptionEnded", result: chain.ended.has(subId) }) });
        }
        if (functionName === "quoteRefund") {
          if (!chain.quoteSupported) return reply({ error: { code: 3, message: "execution reverted", data: "0x" } });
          const held = (chain.subs.get(subId)?.balance ?? 0n) - (chain.pendingEarned.get(subId) ?? 0n);
          return reply({ result: encodeFunctionResult({ abi: feeMarketRegistryAbi, functionName: "quoteRefund", result: [held, false, 0n] }) });
        }
      } else if (to.toLowerCase() === USDC.toLowerCase()) {
        const { functionName } = decodeFunctionData({ abi: erc20, data });
        return reply({ result: encodeFunctionResult({ abi: erc20, functionName: functionName as "balanceOf", result: functionName === "balanceOf" ? chain.tokenBalance : chain.allowance }) });
      } else if (to.toLowerCase() === AGREEMENTS.toLowerCase()) {
        const { functionName } = decodeFunctionData({ abi: feeMarketAgreementsAbi, data });
        if (functionName === "current") {
          return reply({ result: encodeFunctionResult({ abi: feeMarketAgreementsAbi, functionName: "current", result: [chain.agreementVersion, chain.agreementVersion === 0n ? (("0x" + "00".repeat(32)) as Hex) : HASH, ""] }) });
        }
      }
    } catch (e) {
      return reply({ error: { code: -32000, message: `mock failed: ${(e as Error).message}` } });
    }
    return reply({ error: { code: -32000, message: "unmocked call" } });
  });
});
await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
process.env.RPC_URL = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

const { config, ANY_DELEGATE, ROOT_AUTHORITY } = await import("../src/config.js");
const { relayerAddress } = await import("../src/lib/clients.js");
const { validateSwitchRequest, switchSubscriptionId, SwitchBudget, SWITCH_SAME_PLAN_REASON } = await import("../src/services/switchValidator.js");
const { AGREEMENT_REQUIRED_REASON, AGREEMENT_WRONG_PLAN_REASON } = await import("../src/services/agreement.js");

let passed = 0;
let total = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  total++;
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n    ${(e as Error).message}`); process.exitCode = 1; }
}

const OWNER = "0x00000000000000000000000000000000000000aa" as Address;
const OTHER = "0x00000000000000000000000000000000000000bb" as Address;
const PER_SEND = 1n, BUNDLE = 2n, MONTHLY = 3n; // plan ids
const reason = (r: { ok: boolean; reason?: string }) => r.reason ?? "";
/** Subscription 7 is on the bundle plan (5 USDC for 1000 sends) and still holds 4.955 USDC. */
const reset = () => {
  chain.subs.clear(); chain.plans.clear(); chain.ended.clear(); chain.pendingEarned.clear(); chain.quoteSupported = true;
  chain.agreementVersion = 0n; chain.tokenBalance = 100_000_000n; chain.allowance = 100_000_000n;
  chain.plans.set(PER_SEND, { sponsorId: 1n, model: 0, token: USDC, price: 7_000n, quota: 0n, period: 0n, active: true });
  chain.plans.set(BUNDLE, { sponsorId: 1n, model: 1, token: USDC, price: 5_000_000n, quota: 1000n, period: 0n, active: true });
  chain.plans.set(MONTHLY, { sponsorId: 1n, model: 2, token: USDC, price: 30_000_000n, quota: 300n, period: 2_592_000n, active: true });
  chain.subs.set(7n, { planId: BUNDLE, user: OWNER, balance: 4_955_000n, txns: 991n, expiry: 0n });
  config.feeMarketAgreements = AGREEMENTS;
};
type Exec = { target: Address; value: bigint; callData: Hex };
const exec = (target: Address, callData: Hex, value = 0n): Exec => ({ target, value, callData });
const batch = (execs: Exec[]): Hex =>
  encodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], [execs] as never);
const approve = (amount: bigint, token: Address = USDC) => exec(token, encodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), functionName: "approve", args: [config.feeMarketRegistry, amount] }));
const switchPlan = (subId: bigint, planId: bigint, target: bigint, to: Address = config.feeMarketRegistry, value = 0n) =>
  exec(to, encodeFunctionData({ abi: feeMarketRegistryAbi, functionName: "switchPlan", args: [subId, planId, target] }), value);
const topUp = (subId: bigint, amount: bigint) => exec(config.feeMarketRegistry, encodeFunctionData({ abi: feeMarketRegistryAbi, functionName: "topUp", args: [subId, amount] }));
const accept = (planId: bigint) => exec(AGREEMENTS, encodeFunctionData({ abi: feeMarketAgreementsAbi, functionName: "accept", args: [planId, HASH, SIGNATURE] }));
/** A fully pinned, valid delegation by `delegator` for exactly this batch (deadline 5 minutes from now). */
const request = (delegator: Address, execs: Exec[]) => {
  const data = batch(execs);
  const before = Math.floor(Date.now() / 1000) + 300;
  return {
    delegations: [{
      delegate: ANY_DELEGATE, delegator, authority: ROOT_AUTHORITY, salt: "1", signature: "0x",
      caveats: [
        { enforcer: config.redeemerRestrictionEnforcer, terms: relayerAddress, args: "0x" },
        { enforcer: config.limitedCallsEnforcer, terms: pad("0x01"), args: "0x" },
        { enforcer: config.exactExecutionBatchEnforcer, terms: data, args: "0x" },
        { enforcer: config.timestampEnforcer, terms: concat([pad(toHex(0), { size: 16 }), pad(toHex(before), { size: 16 })]), args: "0x" },
      ],
    }],
    executionCallData: data,
  } as never;
};
const check = (execs: Exec[], delegator: Address = OWNER) => validateSwitchRequest(request(delegator, execs));

// ----------------------------------------------------------------------------------------- what is accepted
await test("bundle to per-send: everything carries, nothing has to be paid, so no balance or allowance is needed", async () => {
  reset();
  chain.tokenBalance = 0n; chain.allowance = 0n;
  const r = await check([switchPlan(7n, PER_SEND, 4_955_000n)]);
  assert.equal(r.ok, true, reason(r));
  assert.equal(r.subscriptionId, 7n); assert.equal(r.newPlanId, PER_SEND); assert.equal(r.target, 4_955_000n); assert.equal(r.pay, 0n);
  assert.equal(r.plan?.price, 7_000n, "the new plan, for the node's own bookkeeping");
});
await test("per-send to bundle: only the difference has to be payable", async () => {
  reset();
  chain.subs.set(7n, { planId: PER_SEND, user: OWNER, balance: 965_000n, txns: 0n, expiry: 0n });
  chain.tokenBalance = 4_035_000n; chain.allowance = 4_035_000n; // exactly the difference, not the whole price
  const r = await check([switchPlan(7n, BUNDLE, 5_000_000n)]);
  assert.equal(r.ok, true, reason(r));
  assert.equal(r.pay, 4_035_000n);
  chain.tokenBalance = 4_034_999n;
  assert.match(reason(await check([switchPlan(7n, BUNDLE, 5_000_000n)])), /balance 4034999 is below the amount 4035000/);
});
await test("the difference needs an allowance, or an approve in the batch", async () => {
  reset();
  chain.subs.set(7n, { planId: PER_SEND, user: OWNER, balance: 965_000n, txns: 0n, expiry: 0n });
  chain.allowance = 0n;
  assert.match(reason(await check([switchPlan(7n, BUNDLE, 5_000_000n)])), /not approved/);
  const r = await check([approve(4_035_000n), switchPlan(7n, BUNDLE, 5_000_000n)]);
  assert.equal(r.ok, true, reason(r));
  assert.match(reason(await check([approve(4_035_000n, DAI), switchPlan(7n, BUNDLE, 5_000_000n)])), /approve target is not the plan's payment token/);
});
await test("from a time plan, what it has earned and not yet collected is not counted as held", async () => {
  reset();
  chain.subs.set(7n, { planId: MONTHLY, user: OWNER, balance: 30_000_000n, txns: 300n, expiry: 0n });
  chain.pendingEarned.set(7n, 10_000_000n); // ten days served
  const r = await check([switchPlan(7n, BUNDLE, 20_000_000n)]);
  assert.equal(r.ok, true, reason(r));
  assert.equal(r.pay, 0n);
  // asking for all 30 would need 10 more from the wallet
  const more = await check([switchPlan(7n, BUNDLE, 30_000_000n)]);
  assert.equal(more.pay, 10_000_000n);
  // a registry without the quote: the plain balance is used, and the node's simulation is what decides
  chain.quoteSupported = false;
  assert.equal((await check([switchPlan(7n, BUNDLE, 30_000_000n)])).pay, 0n);
});

// ------------------------------------------------------------------------------------------ what is refused
await test("only the subscription's owner, and only a live subscription of this sponsor", async () => {
  reset();
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)], OTHER)), /not the subscription's owner/);
  assert.match(reason(await check([switchPlan(99n, PER_SEND, 4_955_000n)])), /unknown subscription/);
  chain.ended.add(7n);
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), /has ended/);
  chain.ended.clear();
  chain.plans.set(BUNDLE, { ...chain.plans.get(BUNDLE)!, sponsorId: 2n });
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), /subscription's plan does not belong to this sponsor/);
});
await test("only to another active plan of this sponsor, in the same token", async () => {
  reset();
  assert.equal(reason(await check([switchPlan(7n, BUNDLE, 5_000_000n)])), SWITCH_SAME_PLAN_REASON);
  chain.plans.set(PER_SEND, { ...chain.plans.get(PER_SEND)!, sponsorId: 2n });
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), /new plan does not belong to this sponsor/);
  chain.plans.set(PER_SEND, { ...chain.plans.get(PER_SEND)!, sponsorId: 1n, active: false });
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), /new plan is not active/);
  chain.plans.set(PER_SEND, { ...chain.plans.get(PER_SEND)!, active: true, token: DAI });
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), /different token/);
  assert.match(reason(await check([switchPlan(7n, 42n, 4_955_000n)])), /new plan does not belong to this sponsor/, "a plan that does not exist");
});
await test("a bundle or time plan starts with whole units, and never with so few that more than part of one comes back", async () => {
  reset();
  chain.subs.set(7n, { planId: PER_SEND, user: OWNER, balance: 12_000_000n, txns: 0n, expiry: 0n });
  assert.match(reason(await check([switchPlan(7n, BUNDLE, 4_999_999n)])), /below plan price/);
  assert.match(reason(await check([switchPlan(7n, BUNDLE, 10_000_001n)])), /whole bundles: 10000001 is not a multiple of the price 5000000/);
  assert.match(reason(await check([switchPlan(7n, MONTHLY, 45_000_000n)])), /whole periods/);
  // 12 held: one bundle would hand 7 back at once, which the registry refuses; two bundles (2 back) is the least
  assert.match(reason(await check([switchPlan(7n, BUNDLE, 5_000_000n)])), /ask for at least 10000000/);
  const two = await check([switchPlan(7n, BUNDLE, 10_000_000n)]);
  assert.equal(two.ok, true, reason(two)); assert.equal(two.pay, 0n);
  const three = await check([switchPlan(7n, BUNDLE, 15_000_000n)]);
  assert.equal(three.ok, true, reason(three)); assert.equal(three.pay, 3_000_000n);
});
await test("to a per-send plan everything carries: asking for less is refused, asking for more adds to it", async () => {
  reset();
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_954_999n)])), /everything the subscription holds \(4955000\) carries over/);
  const r = await check([switchPlan(7n, PER_SEND, 5_955_000n)]);
  assert.equal(r.ok, true, reason(r)); assert.equal(r.pay, 1_000_000n);
});
await test("nothing else may ride along: the batch is [switchPlan] or [approve, switchPlan]", async () => {
  reset();
  assert.match(reason(await check([])), /batch must be \[switchPlan\] or \[approve, switchPlan\]/);
  assert.match(reason(await check([approve(1n), approve(1n), switchPlan(7n, PER_SEND, 4_955_000n)])), /batch must be/);
  assert.match(reason(await check([topUp(7n, 1n), switchPlan(7n, PER_SEND, 4_955_000n)])), /first call is not a valid approve/);
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n), approve(1n)])), /last call is not a valid switchPlan/);
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n, USDC)])), /not this sponsor's FeeMarketRegistry/);
  assert.match(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n, config.feeMarketRegistry, 1n)])), /must not send value/);
  assert.match(reason(await check([topUp(7n, 5n)])), /call is not switchPlan/);
});

// ------------------------------------------------------------------------------------ the sponsor agreement
await test("with an agreement published, it must be accepted for the NEW plan, directly before the switch", async () => {
  reset();
  chain.agreementVersion = 1n;
  assert.equal(reason(await check([switchPlan(7n, PER_SEND, 4_955_000n)])), AGREEMENT_REQUIRED_REASON);
  assert.equal(reason(await check([accept(BUNDLE), switchPlan(7n, PER_SEND, 4_955_000n)])), AGREEMENT_WRONG_PLAN_REASON, "the plan being left does not count");
  assert.equal(reason(await check([approve(1n), switchPlan(7n, PER_SEND, 4_955_000n)])), AGREEMENT_REQUIRED_REASON);
  const r = await check([accept(PER_SEND), switchPlan(7n, PER_SEND, 4_955_000n)]);
  assert.equal(r.ok, true, reason(r));
  const withApprove = await check([approve(1_000_000n), accept(PER_SEND), switchPlan(7n, PER_SEND, 5_955_000n)]);
  assert.equal(withApprove.ok, true, reason(withApprove));
  assert.match(reason(await check([accept(PER_SEND), approve(1n), accept(PER_SEND), switchPlan(7n, PER_SEND, 4_955_000n)])), /batch must be \[accept, switchPlan\]/);
});
await test("with the agreement off, an acceptance in the batch is refused like any other extra call", async () => {
  reset();
  config.feeMarketAgreements = null;
  assert.match(reason(await check([accept(PER_SEND), switchPlan(7n, PER_SEND, 4_955_000n)])), /first call is not a valid approve/);
});

// ------------------------------------------------------------------------------------------- the daily limit
await test("the request lock is the subscription's, so a switch never runs beside a send on it", () => {
  reset();
  assert.equal(switchSubscriptionId(batch([approve(1n), switchPlan(7n, PER_SEND, 1n)])), 7n);
  assert.equal(switchSubscriptionId(batch([topUp(7n, 1n)])), null);
  assert.equal(switchSubscriptionId("0x1234"), null);
});
await test("one account gets so many switches in any 24 hours, and is told when the next one is free", () => {
  let now = 1_000_000_000_000;
  const budget = new SwitchBudget(() => 2, () => now);
  assert.equal(budget.retryAfterSec(OWNER), 0);
  budget.count(OWNER);
  now += 3_600_000;
  budget.count(OWNER.toUpperCase().replace("0X", "0x")); // the same account, however it is written
  assert.equal(budget.retryAfterSec(OWNER), 82_800, "free again 24 hours after the first of the two");
  assert.equal(budget.retryAfterSec(OTHER), 0, "another account is not affected");
  now += 82_800_000;
  assert.equal(budget.retryAfterSec(OWNER), 0);
  budget.count(OWNER);
  assert.equal(budget.retryAfterSec(OWNER), 3_600);
  assert.equal(new SwitchBudget(() => 0, () => now).retryAfterSec(OWNER), 0, "0 turns the limit off");
});

node.close();
console.log(`\n${passed}/${total} passed`);
if (passed !== total) process.exitCode = 1;
