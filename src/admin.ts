import { Router, type NextFunction, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "./config.js";
import { asyncHandler, clientIp } from "./middleware.js";
import { adminLimiter, authFailureLimiter } from "./services/abuse.js";
import { m } from "./services/telemetry.js";
import { bearerToken, safeEqual } from "./lib/security.js";
import { getCounters, getLogs, type RelayOutcome } from "./services/stats.js";
import { sponsorTokens, tokenDetails } from "./services/earnings.js";
import { getEarnings, getSponsorStatus } from "./services/registry.js";
import { chainSettleDeps, knownTimePlanSubs, pendingEarnings } from "./services/timePlans.js";
import { cached } from "./lib/cache.js";
import { publicClient, relayerAddress } from "./lib/clients.js";
import { logger } from "./lib/log.js";
import { WindDownError, chainWindDownDeps, previousRegistryStates, windDown, type WindDownAction, type WindDownDeps } from "./services/previousRegistries.js";

const STATUS_LABELS = ["UNVERIFIED", "PENDING", "VERIFIED", "REVOKED"];

/**
 * Bearer-token auth for the dashboard data. Compare against DASHBOARD_TOKEN in constant time. If no token is configured,
 * /admin is disabled entirely (fail closed) so a misconfigured node never exposes stats publicly. Wrong tokens are counted
 * per IP: after 10 in 15 minutes that IP gets 429 until the window ends, so a token cannot be guessed by brute force.
 */
export function requireToken(expected: string, disabledMessage: string, area = "admin") {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) return res.status(503).json({ ok: false, error: disabledMessage });
    const ip = clientIp(req);
    if (authFailureLimiter.isBlocked(ip)) {
      res.setHeader("Retry-After", String(authFailureLimiter.retryAfterSec(ip)));
      return res.status(429).json({ ok: false, error: "too many failed attempts, try again later" });
    }
    if (!safeEqual(bearerToken(req.headers.authorization), expected)) {
      authFailureLimiter.hit(ip);
      m.authFailures.inc({ area });
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
    next();
  };
}

const requireAuth = (req: Request, res: Response, next: NextFunction) =>
  requireToken(config.dashboardToken, "dashboard disabled: set DASHBOARD_TOKEN")(req, res, next);

/** A generous per-IP ceiling on everything under /admin. */
function adminRateLimit(req: Request, res: Response, next: NextFunction) {
  if (!adminLimiter.allow(clientIp(req))) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ ok: false, error: "rate limit exceeded" });
  }
  next();
}

/** `windDownDeps` is given by tests; the node uses the chain and its own transaction manager. */
export function adminRouter(windDownDeps: () => Promise<WindDownDeps> = chainWindDownDeps): Router {
  const router = Router();
  const here = dirname(fileURLToPath(import.meta.url));
  router.use(adminRateLimit);

  // The dashboard HTML is public (it only holds a token input); the DATA endpoints are protected.
  router.get("/", (_req, res) => res.sendFile(join(here, "public", "dashboard.html")));

  router.get(
    "/stats",
    requireAuth,
    asyncHandler(async (_req, res) => {
      const [balance, blockNumber, sponsor, earnings] = await Promise.all([
        publicClient.getBalance({ address: relayerAddress }),
        publicClient.getBlockNumber(),
        getSponsorStatus().catch(() => null),
        // One row per token the plans are paid in, DASHBOARD_EARNINGS_TOKEN first.
        sponsorTokens().then((tokens) =>
          Promise.all(
            tokens.map(async (address) => {
              const [token, claimable, pending] = await Promise.all([
                tokenDetails(address),
                getEarnings(address).catch(() => 0n),
                // One read per known time-plan subscription, and the page polls every few seconds: shared for a minute.
                cached(`pendingTimePlanEarnings:${address}`, 60_000, async () =>
                  knownTimePlanSubs.size() === 0 ? 0n : pendingEarnings((await chainSettleDeps()).details, knownTimePlanSubs, address),
                ).catch(() => 0n),
              ]);
              return { token, claimable: claimable.toString(), pending: pending.toString() };
            }),
          ),
        ),
      ]);
      res.json({
        ok: true,
        node: {
          relayer: relayerAddress,
          sponsorId: config.sponsorId.toString(),
          chainId: config.chainId,
          blockNumber: blockNumber.toString(),
          relayerBalanceWei: balance.toString(),
        },
        onchain: {
          status: sponsor ? (STATUS_LABELS[sponsor.status] ?? String(sponsor.status)) : "unknown",
          active: sponsor?.active ?? false,
          payout: sponsor?.payout ?? null,
          earningsToken: config.dashboardEarningsToken,
          claimableEarnings: earnings[0].claimable,
          // Earned by time plans but not yet moved to the claimable earnings (the node settles on SETTLE_INTERVAL_MS).
          pendingTimePlanEarnings: earnings[0].pending,
          // The same two figures for every payment token; `token` has no symbol or decimals when its contract could not be read.
          earnings,
          timePlanSubscriptions: knownTimePlanSubs.size(),
        },
        counters: getCounters(),
      });
    }),
  );

  router.get("/logs", requireAuth, (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100), 500);
    const outcome = req.query.outcome as RelayOutcome | undefined;
    res.json({ ok: true, logs: getLogs(limit, outcome) });
  });

  // Registries this sponsor served before (PREVIOUS_REGISTRIES): what is left to do on each.
  router.get(
    "/previous",
    requireAuth,
    asyncHandler(async (_req, res) => {
      const registries = config.previousRegistries.length === 0 ? [] : await previousRegistryStates(await windDownDeps());
      res.json({ ok: true, node: relayerAddress, current: config.feeMarketRegistry, token: await tokenDetails(config.dashboardEarningsToken), registries });
    }),
  );

  // The only things the dashboard sends: on a listed previous registry, stop serving, or collect what was earned there
  // (the registry pays the payout address). Signed by the node's own key; see services/previousRegistries.ts.
  router.post(
    "/previous/:action",
    requireAuth,
    asyncHandler(async (req, res) => {
      const action = req.params.action as WindDownAction;
      if (action !== "stop" && action !== "withdraw") return void res.status(404).json({ ok: false, error: "unknown action" });
      const registry = (req.body as { registry?: unknown } | undefined)?.registry;
      if (typeof registry !== "string") return void res.status(400).json({ ok: false, error: "registry is required" });
      try {
        const { hash, state } = await windDown(await windDownDeps(), action, registry);
        logger.info("previous_registry_wind_down", { action, registry: state.address, sponsorId: state.sponsorId, tx: hash, ...(action === "withdraw" ? { amount: state.claimable, token: state.earningsToken, to: state.payout } : {}) });
        res.json({ ok: true, tx: hash, ...(action === "withdraw" ? { amount: state.claimable, to: state.payout } : {}) });
      } catch (e) {
        if (e instanceof WindDownError) return void res.status(e.status).json({ ok: false, error: e.message });
        logger.warn("previous_registry_wind_down_failed", { action, registry, error: (e as Error).message.split("\n")[0] });
        res.status(502).json({ ok: false, error: `could not send it: ${(e as Error).message.split("\n")[0]}` });
      }
    }),
  );

  return router;
}
