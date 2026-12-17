/**
 * Withdraw earned fees to the payout address. Only the payout (cold) key can do this.
 *
 *   SPONSOR_ADMIN_PRIVATE_KEY=0x… npm run sponsor:withdraw            # USDC (DASHBOARD_EARNINGS_TOKEN)
 *   SPONSOR_ADMIN_PRIVATE_KEY=0x… npm run sponsor:withdraw -- 0xToken # another payment token
 *
 * Payout wallet is a Safe (recommended)? No key needed: this writes a Transaction Builder batch for the owners to approve.
 *   npm run sponsor:withdraw -- --safe-batch withdraw.json            # USDC
 *   npm run sponsor:withdraw -- 0xToken --safe-batch withdraw.json
 * Import the file in the Safe app (Apps -> Transaction Builder), review, and collect the owners' signatures.
 *
 * What was earned on a registry the node served before (one listed in PREVIOUS_REGISTRIES): add --registry <address>.
 *   SPONSOR_ADMIN_PRIVATE_KEY=0x… npm run sponsor:withdraw -- --registry 0xOldRegistry
 */
import { writeFileSync } from "node:fs";
import { createWalletClient, getAddress, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "../config.js";
import { feeMarketRegistryAbi } from "../abi.js";
import { chain, publicClient } from "../lib/clients.js";
import { batch, withdrawTxs } from "./safeBatch.js";
import { tokenDetails } from "../services/earnings.js";
import { amountText } from "./tokens.js";

/**
 * The registry to withdraw from and this sponsor's id there: the current one, or with `--registry <address>` one listed
 * in PREVIOUS_REGISTRIES (what was earned on a registry the node has since left).
 */
function withdrawTarget(registryArg: string | undefined): { registry: Address; sponsorId: bigint } {
  if (!registryArg || registryArg.toLowerCase() === config.feeMarketRegistry.toLowerCase()) return { registry: config.feeMarketRegistry, sponsorId: config.sponsorId };
  const previous = config.previousRegistries.find((r) => r.address.toLowerCase() === registryArg.toLowerCase());
  if (!previous) throw new Error(`${registryArg} is neither FEE_MARKET_REGISTRY nor listed in PREVIOUS_REGISTRIES`);
  return { registry: previous.address, sponsorId: previous.sponsorId };
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string, usage: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const [, value] = args.splice(i, 2);
    if (!value) throw new Error(`usage: sponsor:withdraw -- ${usage}`);
    return value;
  };
  const out = option("--safe-batch", "[0xToken] [--registry 0xRegistry] --safe-batch <file.json>");
  const { registry, sponsorId } = withdrawTarget(option("--registry", "[0xToken] --registry <0xRegistry>"));
  const token = getAddress(args.find((a) => /^0x/i.test(a)) ?? config.dashboardEarningsToken);
  const base = { address: registry, abi: feeMarketRegistryAbi } as const;

  const sponsor = (await publicClient.readContract({ ...base, functionName: "sponsors", args: [sponsorId] })) as readonly [string, string, string, number, boolean];
  const payout = getAddress(sponsor[0]);
  const earned = (await publicClient.readContract({ ...base, functionName: "earnings", args: [sponsorId, token] })) as bigint;
  if (earned === 0n) return void console.log(`nothing to withdraw for ${token} on ${registry}`);

  const amount = amountText(earned, await tokenDetails(token));

  if (out) {
    const file = batch(config.chainId, "fee.market: withdraw earnings", `Withdraw ${amount} (${earned} base units of ${token}) for sponsor ${sponsorId} on ${registry} to ${payout}`, withdrawTxs(registry, sponsorId, [token]));
    writeFileSync(out, JSON.stringify(file, null, 2));
    console.log(`✓ wrote ${out}: withdraw ${amount} from ${registry} to the payout address ${payout}. Import it in the payout Safe (Transaction Builder) and have the owners sign.`);
    return;
  }
  const key = process.env.SPONSOR_ADMIN_PRIVATE_KEY;
  if (!key) throw new Error("SPONSOR_ADMIN_PRIVATE_KEY (the sponsor's payout key) is required");
  const admin = privateKeyToAccount(key as `0x${string}`);
  if (payout !== admin.address) throw new Error(`this key is ${admin.address}, but the payout address is ${payout}`);

  const wallet = createWalletClient({ account: admin, chain, transport: http(config.rpcUrl) });
  const hash = await wallet.writeContract({ ...base, functionName: "withdraw", args: [sponsorId, token] });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`withdraw reverted (tx ${hash})`);
  console.log(`✓ withdrew ${amount} from ${registry} to ${admin.address} (tx ${hash})`);
}

main().catch((e) => {
  console.error("✗", (e as Error).message);
  process.exit(1);
});
