/**
 * Offline tests for /refund (the node paying the gas for a subscriber getting their money back), against a mock JSON-RPC
 * node holding two tiny registries: the one this node serves and one it served before.
 *   - the batch is exactly one refund(id) or requestRefund(id), by the subscription's owner, on a registry of this sponsor
 *   - the subscription is open, holds something, and is at that step (asked / waited / sponsor not serving)
 *   - a previous registry is only covered when it is listed, with this sponsor's id there
 *   - one account gets a bounded number of steps a day
 *   npm run test:refund
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress, pad, toHex, type Address, type Hex } from "viem";

const OLD_REGISTRY = getAddress("0x00000000000000000000000000000000000001d0");
const STRANGER_REGISTRY = getAddress("0x00000000000000000000000000000000000002d0");
const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const ZERO32 = ("0x" + "00".repeat(32)) as Hex;

type Sub = { sponsorId: bigint; user: Address; ended: boolean; refundable: bigint; requestedAt: bigint; serving: boolean };
/** Subscriptions by registry (lower case), then id. */
const chain = { subs: new Map<string, Map<bigint, Sub>>(), now: 1_800_000_000n, unreadable: false };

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
process.env.SPONSOR_ID = "3"; // this sponsor's id on the current registry
process.env.PREVIOUS_REGISTRIES = `${OLD_REGISTRY}:1`; // and on the one before
process.env.READ_CACHE_MS = "0";
delete process.env.ALLOWED_TARGETS;

const { feeMarketRegistryAbi } = await import("../src/generated/feeMarketRegistryAbi.js");

const node = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [{ to: string; data: Hex }] };
    const reply = (o: object) => res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, ...o }));
    if (method === "eth_chainId") return reply({ result: "0x89" });
    if (method !== "eth_call") return reply({ error: { code: -32601, message: `unmocked ${method}` } });
    const { to, data } = params[0];
    const registry = chain.subs.get(to.toLowerCase());
    if (!registry || chain.unreadable) return reply({ error: { code: 3, message: "execution reverted", data: "0x" } });
    try {
      const { functionName, args } = decodeFunctionData({ abi: feeMarketRegistryAbi, data });
      if (functionName !== "subscriptionDetails") return reply({ error: { code: -32000, message: "unmocked call" } });
      const s = registry.get(args![0] as bigint) ?? { sponsorId: 0n, user: ZERO, ended: false, refundable: 0n, requestedAt: 0n, serving: true };
      // The registry's own rule: at once while the sponsor is not serving, otherwise a day after it was asked for.
      const claimableAt = s.ended ? 0n : !s.serving ? chain.now : s.requestedAt === 0n ? 0n : s.requestedAt + 86_400n;
      const leaveNow = !s.ended && (!s.serving || (s.requestedAt !== 0n && chain.now >= claimableAt));
      return reply({
        result: encodeFunctionResult({
          abi: feeMarketRegistryAbi,
          functionName: "subscriptionDetails",
          result: {
            planId: 1n, sponsorId: s.sponsorId, user: s.user, paymentToken: USDC, model: 0, sponsorStatus: 2, planActive: true, sponsorActive: s.serving,
            serving: s.serving, ended: s.ended, balance: s.refundable, pendingEarned: 0n, refundable: s.refundable, txnsLeft: 0n, expiry: 0n, txnsUsed: 0n,
            earned: 0n, deposited: s.refundable, refunded: 0n, refundRequestedAt: s.requestedAt, refundClaimableAt: claimableAt, leaveNow, termsChanged: false,
            currentTerms: ZERO32,
          } as never,
        }),
      });
    } catch (e) {
      return reply({ error: { code: -32000, message: `mock failed: ${(e as Error).message}` } });
    }
  });
});
await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
process.env.RPC_URL = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

const { config, ANY_DELEGATE, ROOT_AUTHORITY, parsePreviousRegistries } = await import("../src/config.js");
const { relayerAddress } = await import("../src/lib/clients.js");
const {
  validateRefundRequest, refundCall, refundLockKey, refundRegistries,
  REFUND_NOT_ASKED_REASON, REFUND_ALREADY_ASKED_REASON, REFUND_NO_NEED_TO_ASK_REASON, REFUND_NOTHING_REASON,
} = await import("../src/services/refundValidator.js");
const { SwitchBudget } = await import("../src/services/switchValidator.js");
const CURRENT = config.feeMarketRegistry;

let passed = 0;
let total = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  total++;
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n    ${(e as Error).message}`); process.exitCode = 1; }
}

const OWNER = "0x00000000000000000000000000000000000000aa" as Address;
const OTHER = "0x00000000000000000000000000000000000000bb" as Address;
const reason = (r: { ok: boolean; reason?: string }) => r.reason ?? "";
const policy = config.policy as { allowedTargets: string[] };
/**
 * Current registry: subscription 7 of this sponsor (id 3 there), holding 4.955 USDC, nothing asked for.
 * Previous registry: subscription 4 of this sponsor (id 1 there), holding 0.035 USDC, the sponsor no longer serving.
 */
const reset = () => {
  chain.unreadable = false;
  chain.subs.clear();
  chain.subs.set(CURRENT.toLowerCase(), new Map([[7n, { sponsorId: 3n, user: OWNER, ended: false, refundable: 4_955_000n, requestedAt: 0n, serving: true }]]));
  chain.subs.set(OLD_REGISTRY.toLowerCase(), new Map([[4n, { sponsorId: 1n, user: OWNER, ended: false, refundable: 35_000n, requestedAt: 0n, serving: false }]]));
  chain.subs.set(STRANGER_REGISTRY.toLowerCase(), new Map([[4n, { sponsorId: 1n, user: OWNER, ended: false, refundable: 35_000n, requestedAt: 0n, serving: false }]]));
  policy.allowedTargets = [];
};
const sub = (registry: Address, id: bigint) => chain.subs.get(registry.toLowerCase())!.get(id)!;

type Exec = { target: Address; value: bigint; callData: Hex };
const batch = (execs: Exec[]): Hex =>
  encodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], [execs] as never);
const call = (fn: "refund" | "requestRefund" | "cancelRefund", id: bigint, registry: Address = CURRENT, value = 0n): Exec =>
  ({ target: registry, value, callData: encodeFunctionData({ abi: feeMarketRegistryAbi, functionName: fn, args: [id] }) });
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
const check = (execs: Exec[], delegator: Address = OWNER) => validateRefundRequest(request(delegator, execs));

// ----------------------------------------------------------------------------------------- what is accepted
await test("on the current registry: asking comes first, and taking only once the day is over", async () => {
  reset();
  const ask = await check([call("requestRefund", 7n)]);
  assert.equal(ask.ok, true, reason(ask));
  assert.equal(ask.step, "requestRefund"); assert.equal(ask.subscriptionId, 7n); assert.equal(ask.registry?.current, true); assert.equal(ask.amount, 4_955_000n);
  assert.equal(reason(await check([call("refund", 7n)])), REFUND_NOT_ASKED_REASON);

  sub(CURRENT, 7n).requestedAt = chain.now - 3_600n; // asked an hour ago
  assert.equal(reason(await check([call("requestRefund", 7n)])), REFUND_ALREADY_ASKED_REASON);
  assert.match(reason(await check([call("refund", 7n)])), /the refund wait is not over: the money can be taken back from 2027-01-1[56]T/);

  sub(CURRENT, 7n).requestedAt = chain.now - 86_400n; // a day ago
  const take = await check([call("refund", 7n)]);
  assert.equal(take.ok, true, reason(take));
  assert.equal(take.step, "refund"); assert.equal(take.amount, 4_955_000n);
});
await test("when the sponsor is not serving, the money is taken at once and there is nothing to ask for", async () => {
  reset();
  sub(CURRENT, 7n).serving = false;
  assert.equal((await check([call("refund", 7n)])).ok, true);
  assert.equal(reason(await check([call("requestRefund", 7n)])), REFUND_NO_NEED_TO_ASK_REASON);
});
await test("on a previous registry: the same call, checked against this sponsor's id THERE", async () => {
  reset();
  const r = await check([call("refund", 4n, OLD_REGISTRY)]);
  assert.equal(r.ok, true, reason(r));
  assert.equal(r.registry?.current, false); assert.equal(r.registry?.address, OLD_REGISTRY); assert.equal(r.registry?.sponsorId, 1n);
  assert.equal(r.subscriptionId, 4n); assert.equal(r.amount, 35_000n);
  // sponsor 3 there is someone else, though it is this sponsor's id on the current registry
  sub(OLD_REGISTRY, 4n).sponsorId = 3n;
  assert.match(reason(await check([call("refund", 4n, OLD_REGISTRY)])), /belongs to a different sponsor/);
});
await test("a previous registry is allowed as a call target even when ALLOWED_TARGETS is set, and only for this endpoint", async () => {
  reset();
  policy.allowedTargets = [USDC.toLowerCase()];
  assert.equal((await check([call("refund", 4n, OLD_REGISTRY)])).ok, true);
  const { validateBatchLimits } = await import("../src/services/batchValidation.js");
  assert.match(reason(validateBatchLimits(batch([call("refund", 4n, OLD_REGISTRY)])) as never), /is not allowed by this sponsor/, "every other endpoint still refuses it");
});

// ------------------------------------------------------------------------------------------ what is refused
await test("only one call, only refund or requestRefund, no value, only on a registry of this sponsor", async () => {
  reset();
  assert.match(reason(await check([call("requestRefund", 7n), call("refund", 7n)])), /exactly \[refund\] or \[requestRefund\]/);
  assert.match(reason(await check([call("cancelRefund", 7n)])), /not refund\(uint256\) or requestRefund\(uint256\)/);
  assert.match(reason(await check([call("refund", 7n, CURRENT, 1n)])), /must not send value/);
  assert.match(reason(await check([call("refund", 4n, STRANGER_REGISTRY)])), /not a registry this sponsor serves or served/);
  assert.match(reason(await check([{ target: USDC, value: 0n, callData: call("refund", 7n).callData }])), /not a registry this sponsor serves or served/);
  const long = { ...call("refund", 7n), callData: (call("refund", 7n).callData + "00".repeat(32)) as Hex };
  assert.match(reason(await check([long])), /not refund\(uint256\) or requestRefund\(uint256\)/);
});
await test("only the subscription's owner, and only an open subscription of this sponsor that holds something", async () => {
  reset();
  assert.match(reason(await check([call("requestRefund", 7n)], OTHER)), /not the subscription's owner/);
  assert.match(reason(await check([call("requestRefund", 99n)])), /unknown subscription/);
  sub(CURRENT, 7n).sponsorId = 2n;
  assert.match(reason(await check([call("requestRefund", 7n)])), /belongs to a different sponsor/);
  reset();
  sub(CURRENT, 7n).ended = true;
  assert.match(reason(await check([call("refund", 7n)])), /subscription has ended/);
  reset();
  sub(CURRENT, 7n).refundable = 0n;
  assert.equal(reason(await check([call("requestRefund", 7n)])), REFUND_NOTHING_REASON);
  reset();
  chain.unreadable = true;
  assert.match(reason(await check([call("refund", 4n, OLD_REGISTRY)])), /could not read that subscription/);
});
await test("the delegation still has to pin the batch, like every sponsored request", async () => {
  reset();
  const req = request(OWNER, [call("refund", 4n, OLD_REGISTRY)]) as { executionCallData: Hex };
  req.executionCallData = batch([call("refund", 7n)]);
  assert.match(reason(await validateRefundRequest(req as never)), /pinned batch does not match/);
});

// -------------------------------------------------------------------------------------- locks, settings, limit
await test("the request lock: the subscription's own on the current registry, a separate series on a previous one", () => {
  reset();
  assert.equal(refundLockKey(refundCall(batch([call("refund", 7n)])), OWNER), "sub:7", "the key /relay and /switch use, so a refund never runs beside a send");
  assert.equal(refundLockKey(refundCall(batch([call("refund", 4n, OLD_REGISTRY)])), OWNER), `sub:${OLD_REGISTRY.toLowerCase()}:4`);
  assert.equal(refundLockKey(refundCall("0x1234"), OWNER), `user:${OWNER}`);
  assert.equal(refundCall(batch([call("cancelRefund", 7n)])), null);
});
await test("PREVIOUS_REGISTRIES: an address, or address:sponsorId; never the current registry, never twice", () => {
  assert.deepEqual(refundRegistries().map((r) => [r.address, r.sponsorId, r.current]), [[CURRENT, 3n, true], [OLD_REGISTRY, 1n, false]]);
  assert.deepEqual(parsePreviousRegistries("", 3n), []);
  assert.deepEqual(parsePreviousRegistries(` ${OLD_REGISTRY} , ${STRANGER_REGISTRY}:9 `, 3n), [{ address: OLD_REGISTRY, sponsorId: 3n }, { address: STRANGER_REGISTRY, sponsorId: 9n }]);
  assert.throws(() => parsePreviousRegistries("0x1234", 3n), /not an address/);
  assert.throws(() => parsePreviousRegistries(`${OLD_REGISTRY}:one`, 3n), /expected address or address:sponsorId/);
  assert.throws(() => parsePreviousRegistries(`${OLD_REGISTRY}:1:2`, 3n), /expected address or address:sponsorId/);
  assert.throws(() => parsePreviousRegistries(`${OLD_REGISTRY},${OLD_REGISTRY.toUpperCase().replace("0X", "0x")}`, 3n), /twice/);
  assert.throws(() => parsePreviousRegistries(CURRENT.toLowerCase(), 3n, CURRENT), /lists the current registry/);
});
await test("one account gets so many refund steps in any 24 hours", () => {
  let now = 1_000_000_000_000;
  const budget = new SwitchBudget(() => 2, () => now);
  budget.count(OWNER); budget.count(OWNER);
  assert.equal(budget.retryAfterSec(OWNER), 86_400);
  assert.equal(budget.retryAfterSec(OTHER), 0);
  now += 86_400_000;
  assert.equal(budget.retryAfterSec(OWNER), 0);
  assert.equal(config.policy.refundsPerDay, 6, "the default: three subscriptions, asked for and taken");
  assert.equal(config.policy.relayRefunds, true, "on unless RELAY_REFUNDS=false");
});

node.close();
console.log(`\n${passed}/${total} passed`);
if (passed !== total) process.exitCode = 1;
