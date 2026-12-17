/** Which tokens this sponsor is paid in, and what each is called: for the dashboard and the solvency watch. */
import { getAddress, type Address } from "viem";
import { feeMarketRegistryAbi } from "../abi.js";
import { config } from "../config.js";
import { cached } from "../lib/cache.js";
import { publicClient } from "../lib/clients.js";
import { listedToken, readToken, type Token } from "../sponsor/tokens.js";

const read = (functionName: string, args: readonly unknown[]) =>
  publicClient.readContract({ address: config.feeMarketRegistry, abi: feeMarketRegistryAbi, functionName, args } as never) as Promise<unknown>;

/** DASHBOARD_EARNINGS_TOKEN first, then the token of every plan this sponsor ever listed (a delisted plan can still hold earnings). */
export async function sponsorTokens(): Promise<Address[]> {
  const plans = await cached("sponsorPlanTokens", 300_000, async () => {
    const count = (await read("planCountOf", [config.sponsorId])) as bigint;
    if (count === 0n) return [];
    const ids = (await read("plansOf", [config.sponsorId, 0n, count])) as readonly bigint[];
    return Promise.all(ids.map(async (id) => getAddress(((await read("plans", [id])) as readonly [bigint, number, Address])[2])));
  }).catch(() => [] as Address[]);
  return [...new Set([getAddress(config.dashboardEarningsToken), ...plans])];
}

/** A token's symbol and decimals, or just its address while its contract cannot be read. */
export const tokenDetails = async (address: Address): Promise<(Token & { listed: boolean }) | { address: Address }> => {
  const listed = listedToken(address);
  if (listed) return { ...listed, listed: true };
  return cached(`token:${address.toLowerCase()}`, 86_400_000, async () => ({ ...(await readToken(publicClient, address)), listed: false })).catch(() => ({ address }));
};
