/**
 * Winding down on a registry this sponsor served before (PREVIOUS_REGISTRIES), from the dashboard. Two steps are the
 * sponsor's own there, and both are single calls:
 *
 *   setSponsorActive(id, false)   stop serving: from then on a subscriber there takes their money back at once
 *   withdraw(id, token)           collect what was earned there; the registry pays the payout address, never anyone else
 *
 * The dashboard only ever signs with the node's own key, and only these two calls on a registry the operator listed.
 * Neither can move money anywhere but to the subscribers and to the sponsor's own payout address, which is why the
 * dashboard token is enough for them. When the node's key may not make a call (the payout wallet is another key or a
 * Safe), the call is shown instead, to be sent from that wallet.
 */
import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { config } from "../config.js";
import { feeMarketRegistryAbi } from "../abi.js";
import { cached, invalidate } from "../lib/cache.js";

export type WindDownAction = "stop" | "withdraw";

export interface WindDownStep {
  /** Still to do: the sponsor is serving there / there is something to collect. */
  needed: boolean;
  /** The node's own key may send it now (the call was simulated from that key). */
  nodeCanSend: boolean;
  /** The call itself, for the payout wallet when the node's key may not send it. */
  to: Address;
  data: Hex;
}

export interface PreviousRegistryState {
  address: Address;
  /** This sponsor's id there. */
  sponsorId: string;
  /** False when the sponsor record could not be read there (wrong address, or no provider answered). */
  readable: boolean;
  active: boolean;
  payout: Address | null;
  earningsToken: Address;
  /** Earned there and not yet withdrawn, in the token's base units. */
  claimable: string;
  /** The curator's part: no new subscriptions there, and where the registry says it moved to. Null when unreadable. */
  subscriptionsPaused: boolean | null;
  successor: Address | null;
  stop: WindDownStep;
  withdraw: WindDownStep;
}

export interface WindDownDeps {
  /** The node's own address: the only key the dashboard signs with. */
  node: Address;
  token: Address;
  registries: readonly { address: Address; sponsorId: bigint }[];
  read(registry: Address, functionName: "sponsors" | "earnings" | "subscriptionsPaused" | "successor", args: readonly unknown[]): Promise<unknown>;
  /** True when `from` could send this call now. */
  simulate(from: Address, to: Address, data: Hex): Promise<boolean>;
  /** Sends from the node's key and waits for the receipt. */
  send(to: Address, data: Hex): Promise<{ hash: Hex; success: boolean }>;
}

/** A refusal with the HTTP status the dashboard gets. */
export class WindDownError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "WindDownError";
  }
}

const ZERO = "0x0000000000000000000000000000000000000000";

export async function readPreviousRegistry(deps: WindDownDeps, registry: { address: Address; sponsorId: bigint }): Promise<PreviousRegistryState> {
  const { address, sponsorId } = registry;
  const stopData = encodeFunctionData({ abi: feeMarketRegistryAbi, functionName: "setSponsorActive", args: [sponsorId, false] });
  const withdrawData = encodeFunctionData({ abi: feeMarketRegistryAbi, functionName: "withdraw", args: [sponsorId, deps.token] });
  const [sponsor, earned, paused, successor] = await Promise.all([
    deps.read(address, "sponsors", [sponsorId]).catch(() => null) as Promise<readonly [Address, Address, string, number, boolean] | null>,
    deps.read(address, "earnings", [sponsorId, deps.token]).catch(() => 0n) as Promise<bigint>,
    deps.read(address, "subscriptionsPaused", []).catch(() => null) as Promise<boolean | null>,
    deps.read(address, "successor", []).catch(() => null) as Promise<Address | null>,
  ]);
  const active = sponsor?.[4] ?? false;
  const [nodeCanStop, nodeCanWithdraw] = await Promise.all([
    active ? deps.simulate(deps.node, address, stopData) : false,
    earned > 0n ? deps.simulate(deps.node, address, withdrawData) : false,
  ]);
  return {
    address,
    sponsorId: sponsorId.toString(),
    readable: sponsor !== null,
    active,
    payout: sponsor ? getAddress(sponsor[0]) : null,
    earningsToken: deps.token,
    claimable: earned.toString(),
    subscriptionsPaused: paused,
    successor: successor && successor.toLowerCase() !== ZERO ? getAddress(successor) : null,
    stop: { needed: active, nodeCanSend: nodeCanStop, to: address, data: stopData },
    withdraw: { needed: earned > 0n, nodeCanSend: nodeCanWithdraw, to: address, data: withdrawData },
  };
}

const sending = new Set<string>();

/**
 * Sends one of the two steps from the node's key, after reading the registry again: it refuses a registry that is not
 * listed, a step that is already done (so a repeated click or a stolen token cannot spend gas for nothing), and a call
 * the node's key may not make. One send at a time per step and registry.
 */
export async function windDown(deps: WindDownDeps, action: WindDownAction, registryAddress: string): Promise<{ hash: Hex; state: PreviousRegistryState }> {
  const registry = deps.registries.find((r) => r.address.toLowerCase() === String(registryAddress).toLowerCase());
  if (!registry) throw new WindDownError(404, "that is not a registry listed in PREVIOUS_REGISTRIES");
  const key = `${action}:${registry.address.toLowerCase()}`;
  if (sending.has(key)) throw new WindDownError(409, "this is being sent already: wait for it");
  sending.add(key);
  try {
    const state = await readPreviousRegistry(deps, registry);
    if (!state.readable) throw new WindDownError(502, "could not read this sponsor from that registry: try again");
    const step = action === "stop" ? state.stop : state.withdraw;
    if (!step.needed) throw new WindDownError(409, action === "stop" ? "this sponsor is not serving there any more" : "there is nothing to collect there");
    if (!step.nodeCanSend) {
      throw new WindDownError(403, `the node's key ${deps.node} may not send this: send it from the payout wallet ${state.payout}`);
    }
    const { hash, success } = await deps.send(step.to, step.data);
    if (!success) throw new WindDownError(502, `the transaction reverted (tx ${hash})`);
    return { hash, state };
  } finally {
    sending.delete(key);
    invalidate(CACHE_KEY);
  }
}

const CACHE_KEY = "previousRegistries";

/** Every listed registry, for the dashboard, which asks every few seconds: shared for 20 s. */
export function previousRegistryStates(deps: WindDownDeps): Promise<PreviousRegistryState[]> {
  return cached(CACHE_KEY, 20_000, () => Promise.all(deps.registries.map((r) => readPreviousRegistry(deps, r))));
}

/** The real chain and the real transaction manager, loaded on first use (a test of the logic never needs them). */
export async function chainWindDownDeps(): Promise<WindDownDeps> {
  const { publicClient, relayerAddress } = await import("../lib/clients.js");
  const { sendAndConfirm } = await import("../lib/txManager.js");
  return {
    node: relayerAddress,
    token: config.dashboardEarningsToken,
    registries: config.previousRegistries,
    read: (registry, functionName, args) => publicClient.readContract({ address: registry, abi: feeMarketRegistryAbi, functionName, args } as never),
    simulate: (from, to, data) => publicClient.call({ account: from, to, data }).then(() => true, () => false),
    send: async (to, data) => {
      const { hash, receipt } = await sendAndConfirm({ to, data }, 120_000);
      return { hash, success: receipt.status === "success" };
    },
  };
}
