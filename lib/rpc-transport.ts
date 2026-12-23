import { fallback, http, type Transport } from 'viem';
import { ROBINHOOD_CHAIN } from './robinhood-config';

/**
 * One RPC is one outage away from a product-wide failure (HI-8). Every chain
 * read in the app — browser, keeper and tape — goes through this list, in order,
 * so a dead endpoint costs a retry instead of a round.
 *
 * `NEXT_PUBLIC_*` vars are inlined at build time and are what the browser can
 * see; the non-public names exist for server-only deployments. Order is
 * primary first, then each fallback exactly as configured.
 */
function splitList(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
}

export function robinhoodRpcUrls(): string[] {
  const chainUrl = ROBINHOOD_CHAIN.rpcUrls.default.http[0];
  const primary =
    process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL || process.env.ROBINHOOD_RPC_URL || chainUrl;
  const fallbacks = [
    ...splitList(process.env.NEXT_PUBLIC_ROBINHOOD_RPC_FALLBACKS),
    ...splitList(process.env.ROBINHOOD_RPC_FALLBACKS),
  ];
  return [...new Set([primary, ...fallbacks].filter(Boolean))];
}

/**
 * `rank: false` keeps the configured order (viem otherwise measures latency and
 * can park the primary behind a slower endpoint, which makes an incident harder
 * to reason about than it already is).
 */
export function robinhoodTransport(): Transport {
  const transports = robinhoodRpcUrls().map((url) =>
    http(url, { timeout: 20_000, retryCount: 2 }),
  );
  return transports.length === 1 ? transports[0] : fallback(transports, { rank: false });
}
