/**
 * Payment tokens. A plan can be paid in any ERC-20, so a token's decimals are either on the short list below or read from its own
 * contract, never guessed: a wrong one is a price that is wrong by a factor of a million or more.
 *
 * The list and the labels decide the price text in the published metadata, whose hash is committed on-chain: they must stay the same
 * as the web panel's lib/tokens.ts (fixtures/metadata-parity.json checks both).
 */
import { formatUnits, getAddress, hexToString, isAddress, parseAbi, type Address, type Hex } from "viem";

export interface Token {
  address: Address;
  symbol: string;
  decimals: number;
}

/** Polygon. USDC.e is the older bridged USDC: its contract calls itself "USDC", which is why these names do not come from contracts. */
export const LISTED_TOKENS: readonly Token[] = [
  { address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", symbol: "USDC", decimals: 6 },
  { address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", symbol: "USDT", decimals: 6 },
  { address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", symbol: "USDC.e", decimals: 6 },
  { address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", symbol: "DAI", decimals: 18 },
  { address: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", symbol: "WETH", decimals: 18 },
  { address: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6", symbol: "WBTC", decimals: 8 },
  { address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", symbol: "WPOL", decimals: 18 },
];

export const USDC: Address = LISTED_TOKENS[0].address;
export const MAX_TOKEN_DECIMALS = 36;

export const listedToken = (address: string): Token | undefined => LISTED_TOKENS.find((t) => t.address.toLowerCase() === address.toLowerCase());

/** A token contract can return any text as its symbol: no control, invisible or text-reordering characters, and kept short. */
export function cleanSymbol(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim()
    .slice(0, 12);
}

/** The token a contract describes itself as. Throws when what it says cannot be used as a payment token. */
export function tokenFromChain(address: string, symbol: unknown, decimals: number | bigint): Token {
  const listed = listedToken(address);
  if (listed) return listed;
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > MAX_TOKEN_DECIMALS) throw new Error(`${address} says it has ${decimals} decimals, which cannot be used for a plan's price`);
  return { address: getAddress(address), symbol: cleanSymbol(symbol), decimals: d };
}

/** A listed token by its symbol; any other with its address too, because any contract can call itself "USDC". */
export function tokenLabel(t: Pick<Token, "address" | "symbol">): string {
  const listed = listedToken(t.address);
  if (listed) return listed.symbol;
  const a = getAddress(t.address);
  const short = `${a.slice(0, 6)}…${a.slice(-4)}`;
  return t.symbol ? `${t.symbol} (${short})` : short;
}

/** "1.5 USDT", or the smallest units of a token whose decimals are not known. */
export const amountText = (units: bigint, t: Token | { address: string }): string =>
  "decimals" in t ? `${formatUnits(units, t.decimals)} ${tokenLabel(t)}` : `${units} units of ${getAddress(t.address)}`;

interface TokenReader {
  readContract(args: { address: Address; abi: typeof erc20 | typeof erc20Old; functionName: "symbol" | "decimals" }): Promise<unknown>;
}
const erc20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const erc20Old = parseAbi(["function symbol() view returns (bytes32)"]); // some older tokens

/** Symbol and decimals from the token's contract. Rejects when it has no usable decimals (not an ERC-20, or no answer). */
export async function readToken(client: unknown, address: string): Promise<Token> {
  if (!isAddress(address, { strict: false })) throw new Error(`not a valid address: ${address}`);
  const listed = listedToken(address);
  if (listed) return listed;
  const c = client as TokenReader;
  const at = getAddress(address);
  const decimals = await c.readContract({ address: at, abi: erc20, functionName: "decimals" }).catch(() => {
    throw new Error(`could not read decimals() of ${at}: it is not an ERC-20 token on this chain, or the RPC did not answer`);
  });
  const symbol = await c
    .readContract({ address: at, abi: erc20, functionName: "symbol" })
    .catch(() => c.readContract({ address: at, abi: erc20Old, functionName: "symbol" }).then((b) => hexToString(b as Hex, { size: 32 })))
    .catch(() => "");
  return tokenFromChain(at, symbol, decimals as number);
}
