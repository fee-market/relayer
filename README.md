# fee.market — Sponsor Relayer

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Sponsor-side node for [fee.market](https://fee.market): validates user EIP-7702 / ERC-7710 delegations, **pays gas**, and broadcasts type-4 redemptions. You earn the plan fee; you never custody user funds — on-chain caveat enforcers bound every redemption.

```
wallet ──POST /relay──▶  your node ──▶ redeemDelegations (type-4, you pay gas)
                         validate · simulate · broadcast · chargeUsage
```

Full command reference: **[COMMANDS.md](COMMANDS.md)**.

## Setup in one command

On a fresh Ubuntu VPS, as root:

```bash
git clone https://github.com/fee-market/relayer.git && cd relayer
sudo bash scripts/vps/setup.sh
```

If the server is already prepared, run it as the node user instead: `npm run sponsor:setup`.

**Cloned as root?** That's expected. The root part copies the repo to `/home/<node user>/relayer`, owned by that user, and continues there. If the root clone already holds a `.env`, `sponsor.plans.json`, or `secrets/`, they're moved over. From then on the node runs only from the node user's copy (never as root), and the `/root` clone can be deleted. If an older systemd unit still points at the root clone, `sponsor:ensure-running` re-points it automatically. Later commands run as that user: `sudo -iu sponsor`, then `cd ~/relayer`.

It walks through everything in order, and you can re-run it at any point because it picks up where it left off:

1. Server hardening, Docker, and Node LTS (root part, via `prepare.sh`), then it switches to the node user.
2. Installs packages and builds the node.
3. Writes `.env` (domain, payout address, RPC, thirdweb key).
4. Shows the relayer address and waits until it's funded.
5. Asks how wallets reach the node (Caddy/Docker, nginx, Apache, or Cloudflare Tunnel).
6. Brings up public HTTPS, keeps the node running in the background, and checks the URL. If the check fails, it stays open with retry options.
7. Asks for your profile and plans (`sponsor.plans.json`).
8. Registers you on Polygon (shows a dry run first and asks you to confirm).
9. Shows your status. If you're PENDING, it prints the details to send the curator and can wait for you. Once you're VERIFIED, it lists your plans and you're live.

Run it again after the curator verifies you, or jump straight to that step with `npm run sponsor:setup -- --go-live`.

The steps below are the same flow, done by hand.

## Manual flow (URL first)

Bring up a **reachable HTTPS endpoint**, then configure plans and register. Profile name/region live in `sponsor.plans.json`, not in `.env`.

### 1. Machine + secrets

```bash
git clone https://github.com/fee-market/relayer.git && cd relayer
# VPS (once, as root): sudo bash scripts/vps/prepare.sh
npm run setup
npm run sponsor:init          # .env: relayer key, payout, RPC, IPFS key
# fund the printed relayer address with POL
```

### 2. Public URL (before plans / onboard)

Point DNS at this host, then terminate HTTPS and keep the process running:

```bash
# Caddy + Docker
npm run sponsor:serve

# or nginx / Apache (Certbot, import PEM, self-signed, or Cloudflare Flexible)
sudo bash scripts/vps/setup-proxy.sh apache --domain node.example.com
npm run sponsor:ensure-running

npm run sponsor:check-endpoint   # local + DNS + HTTPS; copyable Cloudflare/.env values
```

Tunnel alternative: `bash scripts/setup-tunnel.sh node.example.com`.

This sets `PUBLIC_DOMAIN` / `PUBLIC_RELAYER_URL` (no `/relay` path). The node should answer `https://your.domain/live` and `/health` while you wait for the curator.

### 3. Plans + on-chain registration

```bash
npm run sponsor:plans:configure   # uses the URL from .env; writes sponsor.plans.json
npm run sponsor:onboard           # register + metadata → PENDING; keeps node running
npm run sponsor:status            # PENDING | VERIFIED | …
# ask the marketplace curator to verify you
npm run sponsor:go                # after VERIFIED: listPlan + start
```

**Verification:** the HTTP process does **not** require VERIFIED — keep it up so the curator can probe you. On-chain `listPlan` (and `sponsor:go`) **does** require VERIFIED.

### Local dev

```bash
npm run setup && npm run sponsor:init
npm run dev
curl localhost:8787/health
```

### Updating a live node

```bash
npm run update    # not bare git pull
```

Resets regenerable lockfile noise, `git pull --ff-only`, `npm ci`, then restarts Docker Compose or `feemarket-relayer.service`. Leaves `.env`, `sponsor.plans.json`, `data/`, and `secrets/` alone.

## Configuration

Copy [`.env.example`](.env.example). Minimum:

| Var | Purpose |
|-----|---------|
| `RPC_URL` | Paid Polygon RPC preferred |
| `RELAYER_PRIVATE_KEY` | Hot key that pays gas (**fund it**) |
| Framework addresses | Defaults for Polygon in `.env.example` |
| `PUBLIC_RELAYER_URL` / `PUBLIC_DOMAIN` | Set after HTTPS works |
| `SPONSOR_ID` | Written by `sponsor:onboard` |
| `SPONSOR_PAYOUT_ADDRESS` | Cold wallet for earnings |
| `DASHBOARD_TOKEN` | Optional `/admin`. With `PREVIOUS_REGISTRIES` set it also allows the two wind-down sends described under "Moving to a new registry", so give it to no one who should only watch |
| `FEE_MARKET_AGREEMENTS` | Optional: the `FeeMarketAgreements` contract. Set, and with a version published there, `/subscribe` refuses a subscription whose batch does not also record the subscriber's acceptance of the sponsor agreement on-chain. Wallet versions from before the agreement cannot subscribe through a node with it on. Empty = not required |

**Not in `.env`:** sponsor name, region, description, website, support URL, plan terms → `sponsor.plans.json` via `sponsor:plans:configure`.

## Changing configuration later

Run these as the node user, in `~/relayer`. The node reads `.env` only when it starts. Plans and profile live on chain, so changing them doesn't need a restart.

| You want to change | Do this | Restart? | Verification |
|---|---|---|---|
| Limits, RPC, CORS, alerts, dashboard token (anything in `.env`) | Edit `.env`, then `npm run sponsor:ensure-running` | Yes, done by that command | Unchanged |
| Code version | `npm run update` | Yes, done by that command | Unchanged |
| Plans, name, region, description, website | `npm run sponsor:plans:configure`, then `npm run sponsor:onboard -- --reverify`. After the curator re-verifies, run `npm run sponsor:setup -- --go-live` to list the new plans. | No | **Back to PENDING** |
| Domain / public URL | `npm run sponsor:setup` and pick the new domain (HTTPS + node), then the plans row above for the new URL | Yes, done by setup | **Back to PENDING** |
| Proxy or certificate (nginx, Apache, Caddy, tunnel) | `npm run sponsor:setup` and answer no to "Publish the node with …?" | Yes, done by setup | Unchanged |
| Relayer key or payout wallet | `npm run sponsor:rotate` from the payout wallet (see [COMMANDS.md](COMMANDS.md)), then update `.env` and run `npm run sponsor:onboard -- --reverify` | Yes (`sponsor:ensure-running`) | **Back to PENDING** |

When in doubt:
- `npm run sponsor:setup` re-checks everything and only redoes what changed.
- `npm run sponsor:onboard -- --dry-run` shows whether a change would reset your verification, without sending anything.
- `npm run sponsor:check-endpoint` confirms the node still answers publicly.

## Common commands

| Script | Role |
|--------|------|
| `sponsor:setup` | **Everything, in order, resumable** (root: `sudo bash scripts/vps/setup.sh`) |
| `sponsor:init` | Write `.env` + relayer key |
| `sponsor:serve` / `ensure-running` | Public HTTPS + background node |
| `sponsor:check-endpoint` | Validate public URL |
| `sponsor:plans:configure` | Profile + plans → JSON |
| `sponsor:onboard` | Register / metadata / keep node up |
| `sponsor:status` / `doctor` | Status & readiness |
| `sponsor:go` | After VERIFIED: list plans + start |
| `sponsor:settle` | Collect what time-plan subscribers have accrued, once, now (the node also does it daily) |

See [COMMANDS.md](COMMANDS.md) for the full list (proxy, rotate, withdraw, tests, …).

## API

| Endpoint | Role |
|----------|------|
| `GET /live` | Process up |
| `GET /health` | Ready to sponsor (RPC + balance); `503` when not |
| `POST /relay` | Redeem a sponsored user batch |
| `POST /subscribe` | Bootstrap subscription |
| `POST /topup` | Add escrow |
| `POST /switch` | Move a subscription to another of your plans, carrying its unspent balance |
| `POST /refund` | Pay the gas for a subscriber getting their money back, on this registry or one you served before |
| `GET /admin/` | Token-gated dashboard: status, earnings, the relay log, and the two steps left on a registry you served before |

Common responses: `200` · `422` validation · `429` rate limit · `503` busy/low balance · `504` sent, not yet confirmed.

Two refusals are about the subscription itself, and apply to `/relay` only:

- `422 "the subscriber has asked to leave: gas-free is off until the refund request is cancelled"`: the subscriber has
  requested a refund (any kind of plan). The registry would still take the charge while the refund delay runs, so the
  node refuses instead; cancelling the request turns sponsoring back on. Top-ups are not affected.
- `429 "daily limit of 200 sends for this time plan reached; next send in 3h 12m"` with `Retry-After`: a subscription
  on a time plan has used `TIME_PLAN_DAILY_SENDS` in the last 24 hours. A send counts once its transaction is out,
  whatever becomes of it; a refused request does not count.

With `FEE_MARKET_AGREEMENTS` set and a version published there, `/subscribe` takes the batch
`[approve (optional), agreements.accept(planId, hash, signature), registry.subscribe(planId, amount)]` and refuses anything else:

- `422 "this sponsor requires the sponsor agreement to be accepted in the same transaction as subscribe"`: the batch has
  no acceptance directly before `subscribe`. This is what a wallet from before the agreement gets.
- `422 "the sponsor agreement in this request is not the current version"`: the acceptance names another text than the
  one published now.
- `422 "the agreement was accepted for a different plan than the one being subscribed to"`.
- `422 "could not read the sponsor agreement contract just now, so this subscription was not sent: try again in a moment"`:
  the node could not read the contract, and does not let a subscription through unaccepted.

The contract checks the signature itself; a bad one makes the batch fail in the node's simulation, before any gas is spent.
`/topup` and `/relay` are not affected.

`POST /switch` changes a subscriber's plan in one transaction (`registry.switchPlan`, registry version 4). What the old
subscription has not spent carries over to the new one and only the difference is taken from the user, instead of a
second full payment while the first sits in escrow. The batch is `[switchPlan(subscriptionId, newPlanId, target)]` or
`[approve, switchPlan]`, with `agreements.accept(newPlanId, …)` directly before `switchPlan` when the agreement is
required. It must come from the subscription's owner, between two of your plans in the same token. `target` is what the
new subscription starts with: whole bundles or periods on a plan sold that way, and at least as many as the old balance
pays for. The answer names the new subscription (`subscriptionId`) and the old one (`fromSubscriptionId`). A switch runs
under the same per-subscription lock as `/relay`. It earns you nothing and costs you its gas, so one account gets
`SWITCHES_PER_DAY` of them in 24 hours (default 4; 0 = off), after which the answer is 429 with `Retry-After`.

`POST /refund` pays the gas for a subscriber getting their money back out of the registry's escrow, so someone who has
never held POL can still leave. The batch is exactly one call by the subscription's own owner:
`requestRefund(subscriptionId)` (starts the one-day wait, needed only while you are serving) or `refund(subscriptionId)`
(pays out and closes it: after the wait, or at once when you are not serving there). The registry only ever pays the
subscriber, so the node decides nothing but whether to pay for the transaction. Anything else is refused before any gas
is spent: someone who is not the owner, a closed or empty subscription, taking before the wait is over, asking twice.
The answer carries `registry`, `step` and `amount` (what came back; 0 for the request step). One account gets
`REFUNDS_PER_DAY` steps in 24 hours (default 6; 0 = no limit), after which the answer is 429 with `Retry-After`;
`RELAY_REFUNDS=false` turns the endpoint off (403) and subscribers pay that gas themselves.

**Moving to a new registry.** List the one you served before in `PREVIOUS_REGISTRIES` (comma-separated, each `address`
or `address:sponsorId`, your id there; `SPONSOR_ID` when left out). Nothing but refunds is sponsored on a previous
registry. The dashboard (`/admin`) then shows each one with the two things left for you to do there, each a button:

- **Stop serving there** (`setSponsorActive(<id>, false)`). From then on each of your subscribers there gets their
  money back in one sponsored call, with no wait.
- **Collect** what you earned there (`withdraw(<id>, token)`). The registry pays your payout wallet.

These are the only things the dashboard sends. They are signed with the node's own key, each is refused once there is
nothing left to do, and on a listed registry they can move money to the subscribers and to your payout wallet, nowhere
else. When the old registry does not accept the node's key for a call (your payout wallet is another key or a Safe),
the page shows the call to send from that wallet instead; for the earnings there is also
`SPONSOR_ADMIN_PRIVATE_KEY=0x… npm run sponsor:withdraw -- --registry <old registry>` (a Safe: add
`--safe-batch file.json` and leave the key out).

## Ops notes

- Keep the relayer key hot with a **limited** balance; top up from cold storage.
- Cap spend with `MAX_GAS_POL` (e.g. `0.1`) / `MAX_GAS_UNITS`.
- Time plans (charged by the day, not by the send): `TIME_PLAN_DAILY_SENDS` (default 200; 0 = off) is the most sends one
  subscription may have sponsored in any 24 hours, and `SETTLE_INTERVAL_MS` (default 24 h; 0 = off) is how often the node
  moves what those subscribers have accrued into your withdrawable earnings (`settleMany`, at most 50 subscriptions per
  transaction, paid by the relayer). Both are kept in `STATE_DIR` and are per node process: two nodes for one sponsor each
  count their own sends and each know only the time-plan subscriptions they served themselves
  (`npm run sponsor:settle -- <id ...>` covers any others).
- The dashboard shows what time plans have earned but the node has not settled yet, next to the claimable earnings.
- One relayer key per process.
- Publishing new metadata or rotating keys returns a VERIFIED sponsor to **PENDING** until re-verified.
