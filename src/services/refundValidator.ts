import { type Address, decodeAbiParameters, getAddress, size, slice, toFunctionSelector } from "viem";
import { config } from "../config.js";
import { feeMarketRegistryAbi } from "../abi.js";
import { publicClient } from "../lib/clients.js";
import { decodeBatch, validateDelegationShape } from "./batchValidation.js";
import { SwitchBudget } from "./switchValidator.js";
import type { ExecutionRequest } from "../types.js";

export const REFUND_SELECTOR = toFunctionSelector("refund(uint256)");
export const REQUEST_REFUND_SELECTOR = toFunctionSelector("requestRefund(uint256)");

export type RefundStep = "requestRefund" | "refund";

/** What the node answers. The wallet matches on these to decide whether to pay the fee itself instead. */
export const REFUNDS_OFF_REASON = "this sponsor does not pay the network fee for leaving: pay it from the wallet instead";
export const REFUND_LIMIT_REASON = "this account has had too many refund steps paid for today: try again later, or pay the network fee from the wallet";
export const REFUND_NOT_ASKED_REASON = "the money has to be asked for first: it can be taken back a day after that";
export const REFUND_ALREADY_ASKED_REASON = "the money on this subscription has already been asked for";
export const REFUND_NO_NEED_TO_ASK_REASON = "the money can be taken back now: there is no need to ask first";
export const REFUND_NOTHING_REASON = "this subscription holds nothing to take back";

export interface RefundRegistry {
  address: Address;
  /** This sponsor's id on that registry. */
  sponsorId: bigint;
  /** The registry the node serves now (as opposed to one it served before). */
  current: boolean;
}

/** The registries a refund is relayed on: the current one, then every one in PREVIOUS_REGISTRIES. */
export function refundRegistries(): RefundRegistry[] {
  return [
    { address: config.feeMarketRegistry, sponsorId: config.sponsorId, current: true },
    ...config.previousRegistries.map((r) => ({ address: r.address, sponsorId: r.sponsorId, current: false })),
  ];
}

export interface RefundCall {
  registry: RefundRegistry;
  step: RefundStep;
  subscriptionId: bigint;
}

/**
 * The one call a /refund batch may hold, read without checking the chain: `refund(id)` or `requestRefund(id)`, no value,
 * on a registry of this sponsor. Throws with the reason otherwise.
 */
export function decodeRefundBatch(executionCallData: `0x${string}`): RefundCall {
  const executions = decodeBatch(executionCallData);
  if (executions.length !== 1) throw new Error("batch must be exactly [refund] or [requestRefund]");
  const e = executions[0];
  const target = getAddress(e.target);
  const registry = refundRegistries().find((r) => getAddress(r.address) === target);
  if (!registry) throw new Error("call target is not a registry this sponsor serves or served");
  if (e.value !== 0n) throw new Error("the call must not send value");
  if (size(e.callData) !== 36) throw new Error("call is not refund(uint256) or requestRefund(uint256)");
  const selector = slice(e.callData, 0, 4).toLowerCase();
  const step: RefundStep | null = selector === REFUND_SELECTOR.toLowerCase() ? "refund" : selector === REQUEST_REFUND_SELECTOR.toLowerCase() ? "requestRefund" : null;
  if (!step) throw new Error("call is not refund(uint256) or requestRefund(uint256)");
  const [subscriptionId] = decodeAbiParameters([{ type: "uint256" }], slice(e.callData, 4)) as [bigint];
  return { registry, step, subscriptionId };
}

/** The same, or null when the batch is not one: for the request lock, before anything is validated. */
export function refundCall(executionCallData: string): RefundCall | null {
  try {
    return decodeRefundBatch(executionCallData as `0x${string}`);
  } catch {
    return null;
  }
}

/**
 * One request at a time per subscription. On the current registry the key is the one /relay and /switch use, so a refund
 * never runs beside a send on the same subscription; a previous registry's ids are a different series.
 */
export function refundLockKey(call: RefundCall | null, delegator: string): string {
  if (!call) return `user:${delegator.toLowerCase()}`;
  return call.registry.current ? `sub:${call.subscriptionId}` : `sub:${call.registry.address.toLowerCase()}:${call.subscriptionId}`;
}

/** What `subscriptionDetails` says that matters here. The same on every registry version this node has served. */
interface Details {
  sponsorId: bigint;
  user: Address;
  ended: boolean;
  refundable: bigint;
  refundRequestedAt: bigint;
  refundClaimableAt: bigint;
  leaveNow: boolean;
}

async function readDetails(registry: Address, id: bigint): Promise<Details | null> {
  try {
    return (await publicClient.readContract({ address: registry, abi: feeMarketRegistryAbi, functionName: "subscriptionDetails", args: [id] })) as unknown as Details;
  } catch {
    return null;
  }
}

export interface RefundValidationResult {
  ok: boolean;
  reason?: string;
  registry?: RefundRegistry;
  step?: RefundStep;
  subscriptionId?: bigint;
  /** What the subscription holds for the subscriber: what `refund` pays them. */
  amount?: bigint;
}

/**
 * /refund pays the gas for a subscriber getting their money back out of the registry's escrow. The registry only pays
 * the subscriber (`refund` sends to the caller, who must be the subscription's owner), and the call runs as the
 * delegator, so the money can go nowhere else; all the node decides is whether to pay for the transaction. The batch
 * must be exactly one call,
 *
 *   registry.requestRefund(subscriptionId)   starts the one-day wait (only while the sponsor is serving)
 *   registry.refund(subscriptionId)          pays out and closes the subscription
 *
 * on the current registry or one listed in PREVIOUS_REGISTRIES, for an open subscription of THIS sponsor owned by the
 * delegator, that holds something and is at that step. A previous registry is where this matters most: once the
 * sponsor has stopped serving there, `refund` works at once, and a subscriber who never held the native token can still
 * get out.
 */
export async function validateRefundRequest(req: ExecutionRequest): Promise<RefundValidationResult> {
  const previous = config.previousRegistries.map((r) => r.address);
  const shape = validateDelegationShape(req.delegations, req.executionCallData as `0x${string}`, req.mode, previous);
  if (!shape.ok) return shape;

  let call: RefundCall;
  try {
    call = decodeRefundBatch(req.executionCallData as `0x${string}`);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const { registry, step, subscriptionId } = call;
  const known = { registry, step, subscriptionId };

  const d = await readDetails(registry.address, subscriptionId);
  if (!d) return { ok: false, reason: "could not read that subscription from the registry", ...known };
  if (d.user === "0x0000000000000000000000000000000000000000") return { ok: false, reason: "unknown subscription", ...known };
  if (d.sponsorId !== registry.sponsorId) return { ok: false, reason: "subscription belongs to a different sponsor", ...known };
  const delegator = req.delegations[req.delegations.length - 1].delegator;
  if (delegator.toLowerCase() !== d.user.toLowerCase()) return { ok: false, reason: "delegator is not the subscription's owner", ...known };
  if (d.ended) return { ok: false, reason: "subscription has ended", ...known };
  if (d.refundable === 0n) return { ok: false, reason: REFUND_NOTHING_REASON, ...known };

  if (step === "refund") {
    if (!d.leaveNow) {
      if (d.refundRequestedAt === 0n) return { ok: false, reason: REFUND_NOT_ASKED_REASON, ...known };
      return { ok: false, reason: `the refund wait is not over: the money can be taken back from ${new Date(Number(d.refundClaimableAt) * 1000).toISOString()}`, ...known };
    }
  } else {
    if (d.refundRequestedAt !== 0n) return { ok: false, reason: REFUND_ALREADY_ASKED_REASON, ...known };
    if (d.leaveNow) return { ok: false, reason: REFUND_NO_NEED_TO_ASK_REASON, ...known };
  }
  return { ok: true, ...known, amount: d.refundable };
}

/** How many refund steps one account has had sponsored in the last 24 hours (REFUNDS_PER_DAY; 0 = no limit). */
export const refundBudget = new SwitchBudget(() => config.policy.refundsPerDay);
