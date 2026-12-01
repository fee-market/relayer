import { toFunctionSelector } from "viem";
import { config, PricingModel } from "../config.js";
import { checkUserCanPay } from "./payment.js";
import { getPlan, getSubscription, heldBySubscriber, isSubscriptionEnded, type Plan } from "./registry.js";
import { decodeBatch, decodeUint256TripleCall, validateApproveCall, validateDelegationShape } from "./batchValidation.js";
import { AGREEMENT_REQUIRED_REASON, AGREEMENT_UNREADABLE_REASON, currentAgreement, validateAcceptCall, type CurrentAgreement } from "./agreement.js";
import type { ExecutionRequest } from "../types.js";

export const SWITCH_SELECTOR = toFunctionSelector("switchPlan(uint256,uint256,uint256)");

/** What the node answers. The wallet matches on these. */
export const SWITCH_LIMIT_REASON = "this account has changed plan too often today: try again later, or leave and subscribe again";
export const SWITCH_SAME_PLAN_REASON = "the subscription is already on that plan: top it up instead";

/**
 * /switch moves a subscriber from one of this sponsor's plans to another in one transaction
 * (`FeeMarketRegistry.switchPlan`, registry version 4): what the old subscription has not spent carries over, and only
 * the difference is taken from the user. Like /topup, the subscription is looked up on-chain, not trusted from the
 * request. The batch must be exactly
 *
 *   [ (optional) paymentToken.approve(registry, amount), registry.switchPlan(subscriptionId, newPlanId, target) ]
 *
 * or, with FEE_MARKET_AGREEMENTS set and a version published there,
 *
 *   [ (optional) approve, agreements.accept(newPlanId, currentHash, signature), registry.switchPlan(...) ]
 *
 * for a live subscription owned by the delegator, between two plans of this sponsor in the same token. `target` is what
 * the new subscription starts with: whole bundles or periods on a plan sold that way, and never so little that more than
 * part of one would come back to the user (the registry refuses that too: it is not a way around the refund wait).
 */
export interface SwitchValidationResult {
  ok: boolean;
  reason?: string;
  subscriptionId?: bigint;
  newPlanId?: bigint;
  target?: bigint;
  /** What has to come from the user's wallet, as things stand now. */
  pay?: bigint;
  plan?: Plan;
}

/** The subscription a /switch request is about, read from its batch without checking anything else (for the request lock). */
export function switchSubscriptionId(executionCallData: string): bigint | null {
  try {
    const executions = decodeBatch(executionCallData as `0x${string}`);
    return decodeUint256TripleCall(executions[executions.length - 1], config.feeMarketRegistry, SWITCH_SELECTOR, "switchPlan(uint256,uint256,uint256)")[0];
  } catch {
    return null;
  }
}

export async function validateSwitchRequest(req: ExecutionRequest): Promise<SwitchValidationResult> {
  const shape = validateDelegationShape(req.delegations, req.executionCallData as `0x${string}`, req.mode);
  if (!shape.ok) return shape;

  let executions;
  try {
    executions = decodeBatch(req.executionCallData as `0x${string}`);
  } catch (e) {
    return { ok: false, reason: `could not decode execution batch: ${(e as Error).message}` };
  }
  // Read before anything else is decided: if the contract cannot be read, nothing is let through unaccepted.
  let agreement: CurrentAgreement | null;
  try {
    agreement = await currentAgreement();
  } catch {
    return { ok: false, reason: AGREEMENT_UNREADABLE_REASON };
  }
  if (agreement) {
    if (executions.length < 2) return { ok: false, reason: AGREEMENT_REQUIRED_REASON };
    if (executions.length > 3) return { ok: false, reason: "batch must be [accept, switchPlan] or [approve, accept, switchPlan]" };
  } else if (executions.length < 1 || executions.length > 2) {
    return { ok: false, reason: "batch must be [switchPlan] or [approve, switchPlan]" };
  }

  let subscriptionId: bigint, newPlanId: bigint, target: bigint;
  try {
    [subscriptionId, newPlanId, target] = decodeUint256TripleCall(
      executions[executions.length - 1],
      config.feeMarketRegistry,
      SWITCH_SELECTOR,
      "switchPlan(uint256,uint256,uint256)",
    );
  } catch (e) {
    return { ok: false, reason: `last call is not a valid switchPlan(): ${(e as Error).message}` };
  }

  const sub = await getSubscription(subscriptionId);
  if (sub.user === "0x0000000000000000000000000000000000000000") return { ok: false, reason: "unknown subscription" };
  const from = await getPlan(sub.planId);
  if (from.sponsorId !== config.sponsorId) return { ok: false, reason: "subscription's plan does not belong to this sponsor", subscriptionId };

  // The registry only lets the subscriber switch, and the call runs as the delegator.
  const delegator = req.delegations[req.delegations.length - 1].delegator;
  if (delegator.toLowerCase() !== sub.user.toLowerCase()) return { ok: false, reason: "delegator is not the subscription's owner", subscriptionId };
  if (await isSubscriptionEnded(subscriptionId)) return { ok: false, reason: "subscription has ended", subscriptionId };

  if (newPlanId === sub.planId) return { ok: false, reason: SWITCH_SAME_PLAN_REASON, subscriptionId };
  const plan = await getPlan(newPlanId);
  if (plan.sponsorId !== config.sponsorId) return { ok: false, reason: "the new plan does not belong to this sponsor", subscriptionId };
  if (!plan.active) return { ok: false, reason: "the new plan is not active", subscriptionId };
  if (plan.paymentToken.toLowerCase() !== from.paymentToken.toLowerCase()) {
    return { ok: false, reason: "the new plan is paid in a different token: leave this subscription and subscribe to the other plan", subscriptionId };
  }

  // What the new subscription may start with, given what the old one still holds for the subscriber.
  const held = await heldBySubscriber(subscriptionId, sub.balance);
  const inUnits = plan.model !== PricingModel.PER_TXN && plan.price !== 0n;
  if (inUnits) {
    const what = plan.model === PricingModel.BULK ? "bundles" : "periods";
    if (target < plan.price) return { ok: false, reason: `amount ${target} is below plan price ${plan.price}`, subscriptionId };
    if (target % plan.price !== 0n) return { ok: false, reason: `this plan is paid in whole ${what}: ${target} is not a multiple of the price ${plan.price}`, subscriptionId };
    if (held >= target + plan.price) {
      return { ok: false, reason: `the subscription holds ${held}, which pays for more whole ${what} than the ${target} asked for: ask for at least ${(held / plan.price) * plan.price}`, subscriptionId };
    }
  } else if (target < held) {
    return { ok: false, reason: `everything the subscription holds (${held}) carries over to this plan: ${target} is less than that`, subscriptionId };
  }

  // What comes before switchPlan: the acceptance (when one is required) directly before it, and before that at most an approve.
  let before = executions.slice(0, -1);
  if (agreement) {
    const accepted = validateAcceptCall(before[before.length - 1], newPlanId, agreement);
    if (!accepted.ok) return { ...accepted, subscriptionId };
    before = before.slice(0, -1);
  }
  const approves = before.length === 1;
  if (approves) {
    try {
      validateApproveCall(before[0], plan);
    } catch (e) {
      return { ok: false, reason: `first call is not a valid approve(): ${(e as Error).message}`, subscriptionId };
    }
  }

  const pay = target > held ? target - held : 0n;
  if (pay > 0n) {
    const can = await checkUserCanPay({ user: sub.user, token: plan.paymentToken, amount: pay, batchApproves: approves });
    if (!can.ok) return { ...can, subscriptionId };
  }
  return { ok: true, subscriptionId, newPlanId, target, pay, plan };
}

/**
 * How many plan switches one account has had sponsored in the last 24 hours. A switch earns the sponsor nothing and
 * costs it gas, so it is bounded (SWITCHES_PER_DAY; 0 = off). Kept in memory: a restart forgets it, which only ever
 * allows a few more.
 */
export class SwitchBudget {
  private readonly sent = new Map<string, number[]>();
  constructor(private readonly limit: () => number, private readonly now: () => number = Date.now) {}

  private recent(account: string): number[] {
    const since = this.now() - 86_400_000;
    const kept = (this.sent.get(account.toLowerCase()) ?? []).filter((t) => t > since);
    if (kept.length) this.sent.set(account.toLowerCase(), kept);
    else this.sent.delete(account.toLowerCase());
    return kept;
  }

  /** Seconds until the next switch is free, or 0 when one is allowed now. */
  retryAfterSec(account: string): number {
    const limit = this.limit();
    if (!(limit > 0)) return 0;
    const kept = this.recent(account);
    if (kept.length < limit) return 0;
    return Math.max(1, Math.ceil((kept[kept.length - limit] + 86_400_000 - this.now()) / 1000));
  }

  count(account: string): void {
    if (this.sent.size > 50_000) this.sent.clear(); // bounded: a flood of accounts never grows this without limit
    this.sent.set(account.toLowerCase(), [...this.recent(account), this.now()]);
  }
}

export const switchBudget = new SwitchBudget(() => config.policy.switchesPerDay);
