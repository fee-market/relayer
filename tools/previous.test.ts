/**
 * Offline tests for winding down on a registry the node served before, from the dashboard (no chain: a tiny registry in
 * memory stands in for it).
 *   - what the dashboard is told: still serving, what is left to collect, whether the node's own key may send each step
 *   - the two steps are sent once, by the node's key, only on a listed registry, only while there is something to do
 *   - a payout wallet that is another key: nothing is sent, the call is shown instead
 *   - over HTTP: the dashboard token is required, and nothing else can be sent through these routes
 *   npm run test:previous
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";

const OLD = getAddress("0x00000000000000000000000000000000000001d0");
const OLDER = getAddress("0x00000000000000000000000000000000000002d0");
const STRANGER = getAddress("0x00000000000000000000000000000000000003d0");
const SAFE = getAddress("0x00000000000000000000000000000000000000fe");
const NEXT = getAddress("0x00000000000000000000000000000000000004d0");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const TOKEN = "correct-horse-battery-staple-token";

// Nothing from a real .env may leak in.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.RPC_URLS = "";
process.env.RPC_URL = "http://127.0.0.1:9";
process.env.CHAIN_ID = "137";
process.env.STATE_DIR = "";
process.env.RELAYER_PRIVATE_KEY ??= "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
process.env.DELEGATION_MANAGER ??= "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";
process.env.DELEGATOR_IMPLEMENTATION ??= "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";
process.env.FEE_MARKET_REGISTRY ??= "0x5bD3b17ee63438C5F6f5B98147E90d1b23DeFE71";
process.env.REDEEMER_RESTRICTION_ENFORCER ??= "0x3003D00cCe2aaE4D9eF74Cd6aFDB478A382BF267";
process.env.SPONSOR_ID = "3";
process.env.PREVIOUS_REGISTRIES = `${OLD}:1,${OLDER}:7`;
process.env.DASHBOARD_TOKEN = TOKEN;

const { config } = await import("../src/config.js");
const { feeMarketRegistryAbi } = await import("../src/generated/feeMarketRegistryAbi.js");
const { relayerAddress: NODE } = await import("../src/lib/clients.js");
const { readPreviousRegistry, previousRegistryStates, windDown, WindDownError } = await import("../src/services/previousRegistries.js");
const { adminRouter } = await import("../src/admin.js");
const { _clearCache } = await import("../src/lib/cache.js");
type WindDownDeps = import("../src/services/previousRegistries.js").WindDownDeps;
const USDC = config.dashboardEarningsToken;

let passed = 0;
let total = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  total++;
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}\n    ${(e as Error).message}`); process.exitCode = 1; }
}

/** One sponsor on one registry, with the registry's own rules for the two calls. */
type Reg = { payout: Address; relayer: Address; active: boolean; earned: bigint; paused: boolean; successor: Address; unreadable?: boolean; revert?: boolean };
const chain = new Map<string, Reg>();
const sent: { to: Address; functionName: string; args: readonly unknown[] }[] = [];
let sendGate: Promise<void> | null = null;

/** What the registry does with a call from `from`: throws like a revert, or changes the sponsor. */
function apply(from: Address, to: Address, data: Hex, commit: boolean): { functionName: string; args: readonly unknown[] } {
  const r = chain.get(to.toLowerCase());
  if (!r) throw new Error("no such registry");
  const { functionName, args } = decodeFunctionData({ abi: feeMarketRegistryAbi, data });
  if (functionName === "setSponsorActive") {
    if (from !== r.payout && from !== r.relayer) throw new Error("NotSponsorRelayer");
    if (commit) r.active = args![1] as boolean;
  } else if (functionName === "withdraw") {
    if (from !== r.payout) throw new Error("NotSponsorRelayer");
    if (commit) r.earned = 0n;
  } else throw new Error(`unexpected call ${functionName}`);
  return { functionName, args: args as readonly unknown[] };
}

const deps: WindDownDeps = {
  node: NODE,
  token: USDC,
  registries: config.previousRegistries,
  read: async (registry, functionName) => {
    const r = chain.get(registry.toLowerCase());
    if (!r || r.unreadable) throw new Error("execution reverted");
    if (functionName === "sponsors") return [r.payout, r.relayer, "ipfs://x", 2, r.active] as const;
    if (functionName === "earnings") return r.earned;
    if (functionName === "subscriptionsPaused") return r.paused;
    return r.successor;
  },
  simulate: async (from, to, data) => {
    try { apply(from, to, data, false); return true; } catch { return false; }
  },
  send: async (to, data) => {
    if (sendGate) await sendGate;
    const r = chain.get(to.toLowerCase())!;
    if (r.revert) return { hash: "0xdead" as Hex, success: false };
    sent.push({ to, ...apply(NODE, to, data, true) });
    return { hash: `0x${String(sent.length).padStart(64, "0")}` as Hex, success: true };
  },
};

/** OLD: the node's key is relayer and payout (a test setup), still serving, 0.055 USDC earned. OLDER: payout is a Safe. */
const reset = () => {
  chain.clear();
  sent.length = 0;
  sendGate = null;
  _clearCache();
  chain.set(OLD.toLowerCase(), { payout: NODE, relayer: NODE, active: true, earned: 55_000n, paused: false, successor: ZERO });
  chain.set(OLDER.toLowerCase(), { payout: SAFE, relayer: NODE, active: true, earned: 1_250_000n, paused: true, successor: NEXT });
};
const refused = async (p: Promise<unknown>, status: number, match: RegExp) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof WindDownError, `expected a refusal, got ${(e as Error).message}`);
    assert.equal(e.status, status);
    assert.match(e.message, match);
    return true;
  });
};

// ------------------------------------------------------------------------------------------------ what is shown
await test("a registry where the node's key is relayer and payout: both steps are needed and the node may send both", async () => {
  reset();
  const s = await readPreviousRegistry(deps, config.previousRegistries[0]);
  assert.equal(s.address, OLD);
  assert.equal(s.sponsorId, "1", "this sponsor's id THERE, not SPONSOR_ID");
  assert.deepEqual([s.readable, s.active, s.payout, s.claimable, s.subscriptionsPaused, s.successor], [true, true, NODE, "55000", false, null]);
  assert.deepEqual([s.stop.needed, s.stop.nodeCanSend, s.withdraw.needed, s.withdraw.nodeCanSend], [true, true, true, true]);
  const stop = decodeFunctionData({ abi: feeMarketRegistryAbi, data: s.stop.data });
  assert.deepEqual([s.stop.to, stop.functionName, stop.args], [OLD, "setSponsorActive", [1n, false]]);
  const withdraw = decodeFunctionData({ abi: feeMarketRegistryAbi, data: s.withdraw.data });
  assert.deepEqual([s.withdraw.to, withdraw.functionName, withdraw.args], [OLD, "withdraw", [1n, USDC]]);
});
await test("a payout wallet that is another key: the node may stop serving (it is the relayer) but not collect", async () => {
  reset();
  const s = await readPreviousRegistry(deps, config.previousRegistries[1]);
  assert.deepEqual([s.sponsorId, s.payout, s.claimable, s.subscriptionsPaused, s.successor], ["7", SAFE, "1250000", true, NEXT]);
  assert.deepEqual([s.stop.needed, s.stop.nodeCanSend, s.withdraw.needed, s.withdraw.nodeCanSend], [true, true, true, false]);
});
await test("nothing left to do: neither step is needed, and nothing is simulated", async () => {
  reset();
  Object.assign(chain.get(OLD.toLowerCase())!, { active: false, earned: 0n });
  let simulated = 0;
  const s = await readPreviousRegistry({ ...deps, simulate: async () => { simulated++; return true; } }, config.previousRegistries[0]);
  assert.deepEqual([s.stop.needed, s.stop.nodeCanSend, s.withdraw.needed, s.withdraw.nodeCanSend], [false, false, false, false]);
  assert.equal(simulated, 0);
});
await test("a registry that cannot be read is said to be unreadable, with nothing to send", async () => {
  reset();
  chain.get(OLD.toLowerCase())!.unreadable = true;
  const s = await readPreviousRegistry(deps, config.previousRegistries[0]);
  assert.deepEqual([s.readable, s.payout, s.stop.needed, s.withdraw.needed, s.subscriptionsPaused], [false, null, false, false, null]);
  await refused(windDown(deps, "stop", OLD), 502, /could not read/);
  assert.equal(sent.length, 0);
});

// ---------------------------------------------------------------------------------------------------- sending
await test("stop serving: one setSponsorActive(id, false) from the node's key; a second time there is nothing to do", async () => {
  reset();
  const { hash, state } = await windDown(deps, "stop", OLD.toLowerCase());
  assert.match(hash, /^0x/);
  assert.equal(state.address, OLD);
  assert.deepEqual(sent, [{ to: OLD, functionName: "setSponsorActive", args: [1n, false] }]);
  assert.equal(chain.get(OLD.toLowerCase())!.active, false);
  await refused(windDown(deps, "stop", OLD), 409, /not serving there any more/);
  assert.equal(sent.length, 1, "nothing is sent for a step that is done");
});
await test("collect: one withdraw(id, token); the amount reported is what was there; then there is nothing to collect", async () => {
  reset();
  const { state } = await windDown(deps, "withdraw", OLD);
  assert.deepEqual(sent, [{ to: OLD, functionName: "withdraw", args: [1n, USDC] }]);
  assert.deepEqual([state.claimable, state.payout], ["55000", NODE]);
  await refused(windDown(deps, "withdraw", OLD), 409, /nothing to collect/);
  assert.equal(sent.length, 1);
});
await test("collect where the payout wallet is another key: refused, naming that wallet, and nothing is sent", async () => {
  reset();
  await refused(windDown(deps, "withdraw", OLDER), 403, new RegExp(`payout wallet ${SAFE}`));
  assert.equal(sent.length, 0);
});
await test("only a registry listed in PREVIOUS_REGISTRIES: not the current one, not a stranger", async () => {
  reset();
  chain.set(STRANGER.toLowerCase(), { payout: NODE, relayer: NODE, active: true, earned: 9n, paused: false, successor: ZERO });
  chain.set(config.feeMarketRegistry.toLowerCase(), { payout: NODE, relayer: NODE, active: true, earned: 9n, paused: false, successor: ZERO });
  await refused(windDown(deps, "stop", STRANGER), 404, /not a registry listed/);
  await refused(windDown(deps, "stop", config.feeMarketRegistry), 404, /not a registry listed/);
  await refused(windDown(deps, "withdraw", config.feeMarketRegistry), 404, /not a registry listed/);
  await refused(windDown(deps, "stop", "not-an-address"), 404, /not a registry listed/);
  assert.equal(sent.length, 0);
});
await test("one send at a time per step and registry; a revert is reported and the step can be tried again", async () => {
  reset();
  let open!: () => void;
  sendGate = new Promise<void>((r) => (open = r));
  const first = windDown(deps, "stop", OLD);
  await new Promise((r) => setTimeout(r, 10));
  await refused(windDown(deps, "stop", OLD), 409, /being sent already/);
  open();
  await first;
  assert.equal(sent.length, 1);

  reset();
  chain.get(OLD.toLowerCase())!.revert = true;
  await refused(windDown(deps, "withdraw", OLD), 502, /reverted \(tx 0xdead\)/);
  chain.get(OLD.toLowerCase())!.revert = false;
  await windDown(deps, "withdraw", OLD);
  assert.equal(sent.length, 1);
});
await test("the list is shared for a few seconds and read again after a step is sent", async () => {
  reset();
  assert.equal((await previousRegistryStates(deps))[0].active, true);
  chain.get(OLD.toLowerCase())!.active = false; // changed behind the cache
  assert.equal((await previousRegistryStates(deps))[0].active, true, "still the shared answer");
  await windDown(deps, "withdraw", OLD);
  const [old, older] = await previousRegistryStates(deps);
  assert.deepEqual([old.active, old.claimable, older.address], [false, "0", OLDER]);
});

// ------------------------------------------------------------------------------------------------- over HTTP
const app = express();
app.use(express.json());
app.use("/admin", adminRouter(async () => deps));
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = (path: string, opts: { token?: string; body?: unknown } = {}) =>
  fetch(`${base}${path}`, {
    method: opts.body === undefined ? "GET" : "POST",
    headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), "content-type": "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });

await test("HTTP: without the dashboard token nothing is shown and nothing is sent", async () => {
  reset();
  assert.equal((await call("/admin/previous")).status, 401);
  assert.equal((await call("/admin/previous/stop", { body: { registry: OLD } })).status, 401);
  assert.equal((await call("/admin/previous/withdraw", { body: { registry: OLD }, token: "wrong" })).status, 401);
  assert.equal(sent.length, 0);
});
await test("HTTP: the list names the node, the current registry and each previous one", async () => {
  reset();
  const body = (await (await call("/admin/previous", { token: TOKEN })).json()) as { ok: boolean; node: string; current: string; registries: { address: string; claimable: string }[] };
  assert.deepEqual([body.ok, body.node, body.current], [true, NODE, config.feeMarketRegistry]);
  assert.deepEqual(body.registries.map((r) => [r.address, r.claimable]), [[OLD, "55000"], [OLDER, "1250000"]]);
});
await test("HTTP: stop and collect answer with the transaction; refusals keep their status and reason", async () => {
  reset();
  const stop = await call("/admin/previous/stop", { token: TOKEN, body: { registry: OLD } });
  assert.equal(stop.status, 200);
  assert.match(((await stop.json()) as { tx: string }).tx, /^0x/);
  const collect = (await (await call("/admin/previous/withdraw", { token: TOKEN, body: { registry: OLD } })).json()) as { ok: boolean; amount: string; to: string };
  assert.deepEqual([collect.ok, collect.amount, collect.to], [true, "55000", NODE]);
  assert.deepEqual(sent.map((s) => s.functionName), ["setSponsorActive", "withdraw"]);

  const again = await call("/admin/previous/stop", { token: TOKEN, body: { registry: OLD } });
  assert.equal(again.status, 409);
  const safe = await call("/admin/previous/withdraw", { token: TOKEN, body: { registry: OLDER } });
  assert.equal(safe.status, 403);
  assert.match(((await safe.json()) as { error: string }).error, new RegExp(SAFE));
  assert.equal((await call("/admin/previous/stop", { token: TOKEN, body: { registry: STRANGER } })).status, 404);
  assert.equal((await call("/admin/previous/stop", { token: TOKEN, body: {} })).status, 400);
  assert.equal((await call("/admin/previous/resume", { token: TOKEN, body: { registry: OLD } })).status, 404, "only the two steps exist");
  assert.equal(sent.length, 2);
});

server.close();
console.log(`\n${passed}/${total} passed`);
if (passed !== total) process.exitCode = 1;
