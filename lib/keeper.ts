/**
 * The keeper — one cron tick, now five jobs.
 *
 * The venue is Pons on Robinhood Chain: the quote hub is WETH and the price
 * comes from the X/WETH pool. Three jobs: draw, price, flush.
 *
 * Rules this file keeps (unchanged from Phase 1):
 *   · Fail closed. No `CRON_SECRET` ⇒ no route runs the authority key.
 *   · Never guess a price. A pool with zero liquidity, a missing pool or a
 *     price outside the sanity band skips the job with a reason.
 *   · Never flush blind. `flush` needs `minRaffleOut`, derived from
 *     the live pool price minus a slippage band, never 0.
 *   · One failed job does not stop the others.
 *
 * BLK-2 closed: `drawNumber` reserves a tier only for the completions it is
 * handed, and the boards live in the mint calldata, not on-chain. Before each
 * draw the keeper rebuilds them from `ConsolesMinted` + the mint transactions
 * (`lib/boards.ts`) and hands `drawNumber` the tiers the previous ball
 * completed. If the index cannot be rebuilt completely, the draw is skipped
 * rather than advanced — a missing board would silently vaporise a win.
 */

import { timingSafeEqual } from 'node:crypto';
import { createPublicClient, createWalletClient, formatUnits, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  FEE_COLLECTOR_ADDRESS,
  FUNNEL_MARKET_ADDRESS,
  MAX_DRAWS,
  RANSOME_GAME_ADDRESS,
  ROUND_WAIT_SECONDS,
  RANSOME_VAULT_ADDRESS,
  ROBINHOOD_CHAIN,
  V3_FACTORY_ADDRESS,
  WETH_ADDRESS,
} from './robinhood-config';
import { FEE_COLLECTOR_ABI, RANSOME_GAME_ABI, RANSOME_VAULT_ABI } from './game-abi';
import { collectSessionDevices, computeCompletions, type Completion } from './boards';
import { robinhoodTransport } from './rpc-transport';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

/** One ball a minute, measured from `Session.startedAt` — the UI's clock too. */
export const DRAW_SECONDS = 60;

/** A price outside this band is treated as garbage and never written. */
const DEFAULT_PRICE_MIN_8DP = 1n; //                $0.00000001
const DEFAULT_PRICE_MAX_8DP = 100_000_000_000n; //  $1,000

const POOL_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
  'function liquidity() view returns (uint128)',
]);

const V3_FACTORY_ABI = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
]);

const FUNNEL_MARKET_ABI = parseAbi([
  'function ethPriceInUsd() view returns (uint256)',
  'function setEthPriceInUsd(uint256) external',
]);

/* ── the clock ──────────────────────────────────────────────────────────── */

/** Unix seconds at which the next ball is due. */
export function nextDrawAt(startedAtSeconds: number, drawCount: number): number {
  return startedAtSeconds + (drawCount + 1) * DRAW_SECONDS;
}

/**
 * True when the round owes a ball. Deliberately a pure function: the keeper is
 * the only writer, so "due" has to be reproducible from chain state alone.
 */
export function drawIsDue(startedAtSeconds: number, drawCount: number, nowSeconds: number): boolean {
  if (drawCount >= MAX_DRAWS) return false;
  return nowSeconds >= nextDrawAt(startedAtSeconds, drawCount);
}

/* ── the price math ─────────────────────────────────────────────────────── */

/** sqrtPriceX96 → token1 per token0, in raw units. */
export function sqrtPriceToPrice(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 <= 0n) return 0;
  const ratio = Number(sqrtPriceX96) / 2 ** 96;
  return ratio * ratio;
}

/**
 * Raw pool ratio → human units of `base` quoted in `quote`, for whatever order
 * the pool sorted the two tokens into.
 *
 * `raw` is always token1-per-token0; when `baseIsToken0` the human price is
 * `raw × 10^(dBase − dQuote)`, otherwise the ratio is inverted first.
 */
export function humanPrice(raw: number, baseIsToken0: boolean, dBase: number, dQuote: number): number {
  if (!(raw > 0)) return 0;
  const scaled = raw * 10 ** (dBase - dQuote);
  return baseIsToken0 ? scaled : 1 / scaled;
}

/**
 * Token price in USD at 8 dp, or null when the inputs cannot describe a price.
 * `tokenInQuote` is quote-per-token; `quoteInUsd` is USD per quote.
 */
export function priceUsd8dp(tokenInQuote: number, quoteInUsd: number): bigint | null {
  const usd = tokenInQuote * quoteInUsd;
  if (!Number.isFinite(usd) || usd <= 0) return null;
  const price = BigInt(Math.round(usd * 1e8));
  return price > 0n ? price : null;
}

export function priceInBand(price8dp: bigint, min = DEFAULT_PRICE_MIN_8DP, max = DEFAULT_PRICE_MAX_8DP): boolean {
  return price8dp >= min && price8dp <= max;
}

/**
 * Write only when the price actually moved. At one tick a minute, writing an
 * unchanged price is pure gas; `driftBps` (default 1 %) is the dead band.
 */
export function shouldWritePrice(current: bigint, next: bigint, driftBps = 100): boolean {
  if (next <= 0n) return false;
  if (current <= 0n) return true;
  const diff = current > next ? current - next : next - current;
  return diff * 10_000n >= current * BigInt(driftBps);
}

/**
 * `minRaffleOut` for `FeeCollector.flush`, from the pool's own price.
 * `tokensPerQuote` is the mid price (RAFFLE per 1 quote); `slippageBps` covers
 * the pool fee plus normal movement (300 default).
 */
export function minRaffleOutFor(
  pendingQuote: bigint,
  tokensPerQuote: number,
  tokenDecimals: number,
  slippageBps: number,
): bigint {
  if (pendingQuote <= 0n || !(tokensPerQuote > 0)) return 0n;
  const priceScaled = BigInt(Math.round(tokensPerQuote * 1e18));
  const in18 = (pendingQuote * priceScaled) / 10n ** 18n;
  const inTokenUnits =
    tokenDecimals === 18
      ? in18
      : tokenDecimals > 18
        ? in18 * 10n ** BigInt(tokenDecimals - 18)
        : in18 / 10n ** BigInt(18 - tokenDecimals);
  const keepBps = BigInt(10_000 - Math.min(Math.max(slippageBps, 0), 2_000));
  const out = (inTokenUnits * keepBps) / 10_000n - 1n;
  return out > 0n ? out : 0n;
}

/* ── auth ───────────────────────────────────────────────────────────────── */

export type CronAuth = {
  ok: boolean;
  /** HTTP status the route should answer with (200 when ok). */
  status: number;
  error?: string;
};

/**
 * HI-4, fail closed. `/api/draw` and `/api/keeper` both sign with the authority
 * key, so an unset `CRON_SECRET` means "refuse", not "allow everyone".
 * Comparison is constant-time; the length check leaks nothing useful.
 */
export function checkCronAuth(authorization: string | null): CronAuth {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return {
      ok: false,
      status: 503,
      error: 'CRON_SECRET is not set — refusing to run the authority signer (fail closed).',
    } satisfies CronAuth;
  }
  const given = Buffer.from(authorization || '');
  const expected = Buffer.from(`Bearer ${secret}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, status: 401, error: 'Unauthorized' } satisfies CronAuth;
  }
  return { ok: true, status: 200 } satisfies CronAuth;
}

/* ── chain access ───────────────────────────────────────────────────────── */

function rpcUrl(): string {
  return process.env.ROBINHOOD_RPC_URL || ROBINHOOD_CHAIN.rpcUrls.default.http[0];
}

function publicClient() {
  // Ordered fallbacks, same list as the browser (HI-8).
  return createPublicClient({ chain: ROBINHOOD_CHAIN as any, transport: robinhoodTransport() });
}

function authorityClient() {
  const raw = process.env.AUTHORITY_PRIVATE_KEY;
  if (!raw) throw new Error('AUTHORITY_PRIVATE_KEY is not set');
  const account = privateKeyToAccount((raw.startsWith('0x') ? raw : `0x${raw}`) as `0x${string}`);
  return createWalletClient({ account, chain: ROBINHOOD_CHAIN as any, transport: http(rpcUrl()) });
}

type Market = {
  /** RAFFLE per 1 WETH, for flush minRaffleOut. Null when unreadable. */
  tokensPerQuote: number | null;
  /** USD price of one RAFFLE at 8 dp, when priced. */
  price8dp: bigint | null;
  /** USD price of one WETH at 8 dp, when the WETH/USDG pool is readable. */
  ethUsd8dp: bigint | null;
  tokenDecimals: number;
  /** Which rail priced it. */
  rail: 'weth-v3' | 'env';
  note: string;
};

/** Legacy Robinhood WETH two-hop path (kept for local harness + 4663). */
async function readWethMarket(client: any): Promise<Market> {
  const game = RANSOME_GAME_ADDRESS;
  const [token, wethRaw, usdg, dexFee] = (await Promise.all([
    client.readContract({ address: game, abi: RANSOME_GAME_ABI, functionName: 'xToken' }),
    client.readContract({ address: game, abi: RANSOME_GAME_ABI, functionName: 'weth' }),
    client.readContract({ address: game, abi: RANSOME_GAME_ABI, functionName: 'usdgToken' }),
    client.readContract({ address: game, abi: RANSOME_GAME_ABI, functionName: 'dexPoolFee' }),
  ])) as [`0x${string}`, `0x${string}`, `0x${string}`, number];

  const weth = wethRaw && wethRaw !== ZERO_ADDRESS ? wethRaw : WETH_ADDRESS;
  const notes: string[] = [];
  let tokenDecimals = 18;

  try {
    tokenDecimals = Number(
      await client.readContract({
        address: token,
        abi: parseAbi(['function decimals() view returns (uint8)']),
        functionName: 'decimals',
      }),
    );
  } catch {
    notes.push('token decimals unreadable — assuming 18');
  }

  let tokensPerQuote: number | null = null; // WETH per RAFFLE → inverted to RAFFLE? we store quote-per-token? see below
  // We store RAFFLE-per-WETH here to match minRaffleOutFor's tokensPerQuote.
  let wethInUsdg: number | null = null;
  let poolFee = Number(dexFee) || 10_000;

  const tokenPool = await findPool(client, token, weth, poolFee);
  if (!tokenPool) {
    notes.push('no token/WETH pool at any fee tier');
  } else {
    try {
      const read = await readPool(client, tokenPool);
      if ('error' in read) {
        notes.push(read.error);
      } else {
        const tokenIsToken0 = read.token0.toLowerCase() === token.toLowerCase();
        const tokenInWeth = humanPrice(read.price, tokenIsToken0, tokenDecimals, 18);
        // tokenInWeth = WETH per RAFFLE; invert → RAFFLE per WETH
        if (tokenInWeth > 0) tokensPerQuote = 1 / tokenInWeth;
        else notes.push('token/WETH price read as zero');
      }
    } catch (e: any) {
      notes.push(`token/WETH pool unreadable: ${e?.shortMessage || e?.message || 'unknown'}`);
    }
  }

  if (!usdg || usdg === ZERO_ADDRESS) {
    notes.push('game has no USDG address — USD pricing unavailable');
  } else {
    const usdPool = await findPool(client, weth, usdg, 100);
    if (!usdPool) {
      notes.push('no WETH/USDG pool at any fee tier');
    } else {
      try {
        const read = await readPool(client, usdPool);
        if ('error' in read) {
          notes.push(read.error);
        } else {
          const wethIsToken0 = read.token0.toLowerCase() === weth.toLowerCase();
          const usd = humanPrice(read.price, wethIsToken0, 18, 6);
          if (usd > 1 && usd < 1e7) wethInUsdg = usd;
          else notes.push(`WETH/USDG price out of range (${usd})`);
        }
      } catch (e: any) {
        notes.push(`WETH/USDG pool unreadable: ${e?.shortMessage || e?.message || 'unknown'}`);
      }
    }
  }

  // tokenInWeth = WETH per RAFFLE; convert to USD: (WETH per RAFFLE) * (USD per WETH)
  // But tokensPerQuote above is RAFFLE per WETH. For priceUsd8dp we need WETH-per-RAFFLE.
  const tokenInWeth = tokensPerQuote && tokensPerQuote > 0 ? 1 / tokensPerQuote : 0;
  const price8dp = tokenInWeth > 0 && wethInUsdg ? priceUsd8dp(tokenInWeth, wethInUsdg) : null;

  let finalPrice = price8dp;
  if (finalPrice === null && process.env.TOKEN_PRICE_USD_8DP) {
    try {
      finalPrice = BigInt(process.env.TOKEN_PRICE_USD_8DP);
    } catch {
      /* ignore */
    }
  }

  // WETH/USD at 8 dp, used by the funnel market to price voted coins.
  const ethUsd8dp =
    wethInUsdg && wethInUsdg > 0 ? BigInt(Math.round(wethInUsdg * 1e8)) : null;

  return {
    tokensPerQuote: tokensPerQuote,
    price8dp: finalPrice,
    ethUsd8dp,
    tokenDecimals,
    rail: 'weth-v3',
    note: notes.join('; '),
  };
}

async function findPool(client: any, a: `0x${string}`, b: `0x${string}`, preferred: number): Promise<`0x${string}` | null> {
  const tiers = Array.from(new Set([preferred, 10_000, 3_000, 500, 100].filter((f) => f > 0)));
  for (const fee of tiers) {
    try {
      const pool = (await client.readContract({
        address: V3_FACTORY_ADDRESS,
        abi: V3_FACTORY_ABI,
        functionName: 'getPool',
        args: [a, b, fee],
      })) as `0x${string}`;
      if (pool && pool !== ZERO_ADDRESS) return pool;
    } catch {
      // No factory at this address (e.g. the local chain) — keep looking.
    }
  }
  return null;
}

type PoolRead = { price: number; token0: `0x${string}` } | { error: string };

async function readPool(client: any, pool: `0x${string}`): Promise<PoolRead> {
  const [slot0, token0, liquidity] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'slot0' }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'token0' }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity' }),
  ]);
  if (liquidity === 0n) return { error: `pool ${pool} has zero liquidity` };
  return { price: sqrtPriceToPrice(slot0[0] as bigint), token0: token0 as `0x${string}` };
}

async function readMarket(client: any): Promise<Market | null> {
  // Env override short-circuits everything (useful when no pool is readable).
  const envPrice = process.env.TOKEN_PRICE_USD_8DP;
  // WETH two-hop path (local harness / 4663).
  try {
    const m = await readWethMarket(client);
    if (envPrice && m.price8dp === null) {
      try {
        m.price8dp = BigInt(envPrice);
        m.rail = 'env';
      } catch {
        /* ignore */
      }
    }
    return m;
  } catch {
    return null;
  }
}

/* ── the tick ───────────────────────────────────────────────────────────── */

export type KeeperStep = {
  name: 'draw' | 'price' | 'funnelPrice' | 'flush';
  status: 'done' | 'skipped' | 'failed';
  detail: string;
  txHash?: `0x${string}`;
};

export type KeeperResult = { ok: boolean; ts: number; steps: KeeperStep[] };

async function drawStep(client: any, nowMs: number): Promise<KeeperStep> {
  const game = RANSOME_GAME_ADDRESS;
  try {
    const paused = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'paused',
    })) as boolean;
    if (paused) return { name: 'draw', status: 'skipped', detail: 'game is paused' };

    const sessionId = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'currentSessionId',
    })) as bigint;
    const s = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'getSession',
      args: [sessionId],
    })) as [bigint, number, boolean, bigint, readonly number[]];

    const drawCount = Number(s[1]);
    const active = Boolean(s[2]);
    const startedAt = Number(s[3]);
    const nowSec = Math.floor(nowMs / 1000);

    if (!active) return { name: 'draw', status: 'skipped', detail: `session ${sessionId} is inactive` };

    // A new round waits for mints and votes before its draws start. Starting it
    // fixes the pot: funnel, held mints and voted coins all enter before draw 1.
    const drawing = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'isDrawing',
      args: [sessionId],
    })) as boolean;
    if (!drawing) {
      const since = Number(
        await client.readContract({
          address: game,
          abi: RANSOME_GAME_ABI,
          functionName: 'waitingSince',
          args: [sessionId],
        }),
      );
      const startAt = since + ROUND_WAIT_SECONDS;
      if (nowSec < startAt) {
        return {
          name: 'draw',
          status: 'skipped',
          detail: `round ${sessionId} starts in ${startAt - nowSec}s (waiting for mints and votes)`,
        };
      }
      const wallet = authorityClient();
      const hash = (await wallet.writeContract({
        address: game,
        abi: RANSOME_GAME_ABI,
        functionName: 'startRound',
        chain: ROBINHOOD_CHAIN as any,
        account: wallet.account,
      })) as `0x${string}`;
      await client.waitForTransactionReceipt({ hash });
      return {
        name: 'draw',
        status: 'done',
        detail: `session ${sessionId} started with its final pot`,
        txHash: hash,
      };
    }

    if (drawCount >= MAX_DRAWS) {
      return { name: 'draw', status: 'skipped', detail: `session ${sessionId} is at draw ${MAX_DRAWS}/${MAX_DRAWS}` };
    }
    if (!drawIsDue(startedAt, drawCount, nowSec)) {
      const dueAt = nextDrawAt(startedAt, drawCount);
      return {
        name: 'draw',
        status: 'skipped',
        detail: `next ball in ${dueAt - nowSec}s (session ${sessionId}, draw ${drawCount + 1})`,
      };
    }

    // Declare the tiers the PREVIOUS ball completed. The ball about to be drawn
    // is chosen inside the transaction from prevrandao, so its completions are
    // unknowable now; the contract allows declaring one draw late, and this is
    // that draw (`drawnUpTo - completedAt <= 1`).
    let completions: Completion[] = [];
    let declaredNote = '';
    if (drawCount > 0) {
      const drawn = Array.from(s[4]).map(Number);
      try {
        const expected = Number(
          await client.readContract({
            address: game,
            abi: RANSOME_GAME_ABI,
            functionName: 'sessionDeviceCount',
            args: [sessionId],
          }),
        );
        const devices = await collectSessionDevices(client, game, sessionId, expected);
        if (devices.length < expected) {
          return {
            name: 'draw',
            status: 'skipped',
            detail: `board index incomplete (${devices.length}/${expected}) — refusing to draw so no completed win is lost`,
          };
        }
        completions = computeCompletions(devices, drawn, drawCount);
        declaredNote = ` · declared ${completions.length} tier(s) from draw ${drawCount}`;
      } catch (e: any) {
        return {
          name: 'draw',
          status: 'skipped',
          detail: `board index failed — refusing to draw (${e?.shortMessage || e?.message || 'unknown'})`,
        };
      }
    }

    const wallet = authorityClient();
    const hash = (await wallet.writeContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'drawNumber',
      args: [completions.map((c) => ({ deviceId: BigInt(c.deviceId), winType: c.winType }))],
      chain: ROBINHOOD_CHAIN as any,
      account: wallet.account,
    })) as `0x${string}`;
    await client.waitForTransactionReceipt({ hash });

    const after = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'getSession',
      args: [sessionId],
    })) as [bigint, number, boolean, bigint, readonly number[]];
    const drawn = Array.from(after[4]).map(Number);
    return {
      name: 'draw',
      status: 'done',
      detail: `session ${sessionId} draw ${drawCount + 1} → ${drawn[drawn.length - 1]}${declaredNote}`,
      txHash: hash,
    };
  } catch (e: any) {
    return { name: 'draw', status: 'failed', detail: e?.shortMessage || e?.message || 'draw failed' };
  }
}

async function priceStep(client: any, market: Market | null): Promise<KeeperStep> {
  const game = RANSOME_GAME_ADDRESS;
  try {
    if (!market) return { name: 'price', status: 'skipped', detail: 'market unreadable' };
    if (market.price8dp === null) {
      return { name: 'price', status: 'skipped', detail: market.note || 'no pool price' };
    }
    if (!priceInBand(market.price8dp)) {
      return {
        name: 'price',
        status: 'skipped',
        detail: `pool price ${market.price8dp} (8 dp) is outside the sanity band`,
      };
    }

    const current = (await client.readContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'tokenPriceInUsd',
    })) as bigint;

    const driftBps = Number(process.env.KEEPER_PRICE_DRIFT_BPS ?? 100);
    if (!shouldWritePrice(current, market.price8dp, driftBps)) {
      return { name: 'price', status: 'skipped', detail: `unchanged within ${driftBps} bps (${current} at 8 dp)` };
    }

    const wallet = authorityClient();
    const hash = (await wallet.writeContract({
      address: game,
      abi: RANSOME_GAME_ABI,
      functionName: 'setTokenPriceInUsd',
      args: [market.price8dp],
      chain: ROBINHOOD_CHAIN as any,
      account: wallet.account,
    })) as `0x${string}`;
    await client.waitForTransactionReceipt({ hash });

    return {
      name: 'price',
      status: 'done',
      detail: `tokenPriceInUsd ${current} → ${market.price8dp} (8 dp) [${market.rail}]`,
      txHash: hash,
    };
  } catch (e: any) {
    return { name: 'price', status: 'failed', detail: e?.shortMessage || e?.message || 'price refresh failed' };
  }
}

async function funnelPriceStep(client: any, market: Market | null): Promise<KeeperStep> {
  const funnel = FUNNEL_MARKET_ADDRESS;
  try {
    if (!funnel || funnel === ZERO_ADDRESS) {
      return { name: 'funnelPrice', status: 'skipped', detail: 'FUNNEL_MARKET_ADDRESS not configured' };
    }
    if (!market || market.ethUsd8dp === null) {
      return { name: 'funnelPrice', status: 'skipped', detail: market?.note || 'no WETH/USD price' };
    }
    const price = market.ethUsd8dp;
    // Sanity band for ETH: $0.10 .. $1,000,000 (8 dp).
    if (price < 10_000_000n || price > 100_000_000_000_000n) {
      return { name: 'funnelPrice', status: 'skipped', detail: `ETH price ${price} (8 dp) is outside the sanity band` };
    }

    const current = (await client.readContract({
      address: funnel,
      abi: FUNNEL_MARKET_ABI,
      functionName: 'ethPriceInUsd',
    })) as bigint;

    const driftBps = Number(process.env.KEEPER_PRICE_DRIFT_BPS ?? 100);
    if (!shouldWritePrice(current, price, driftBps)) {
      return { name: 'funnelPrice', status: 'skipped', detail: `unchanged within ${driftBps} bps (${current} at 8 dp)` };
    }

    const wallet = authorityClient();
    const hash = (await wallet.writeContract({
      address: funnel,
      abi: FUNNEL_MARKET_ABI,
      functionName: 'setEthPriceInUsd',
      args: [price],
      chain: ROBINHOOD_CHAIN as any,
      account: wallet.account,
    })) as `0x${string}`;
    await client.waitForTransactionReceipt({ hash });

    return {
      name: 'funnelPrice',
      status: 'done',
      detail: `FunnelMarket.ethPriceInUsd ${current} → ${price} (8 dp)`,
      txHash: hash,
    };
  } catch (e: any) {
    return { name: 'funnelPrice', status: 'failed', detail: e?.shortMessage || e?.message || 'funnel price refresh failed' };
  }
}

async function flushStep(client: any, market: Market | null): Promise<KeeperStep> {
  try {
    if (!FEE_COLLECTOR_ADDRESS || FEE_COLLECTOR_ADDRESS === ZERO_ADDRESS) {
      return { name: 'flush', status: 'skipped', detail: 'FEE_COLLECTOR_ADDRESS not configured' };
    }
    const canFlush = (await client.readContract({
      address: FEE_COLLECTOR_ADDRESS,
      abi: FEE_COLLECTOR_ABI,
      functionName: 'canFlush',
    })) as boolean;
    if (!canFlush) {
      const pending = (await client.readContract({
        address: FEE_COLLECTOR_ADDRESS,
        abi: FEE_COLLECTOR_ABI,
        functionName: 'pending',
      })) as bigint;
      return {
        name: 'flush',
        status: 'skipped',
        detail: `below threshold or paused (${formatUnits(pending, 18)} WETH pending)`,
      };
    }
    if (!market || market.tokensPerQuote === null) {
      return {
        name: 'flush',
        status: 'skipped',
        detail: `cannot price the swap: ${market?.note || 'market unreadable'}`,
      };
    }

    const pending = (await client.readContract({
      address: FEE_COLLECTOR_ADDRESS,
      abi: FEE_COLLECTOR_ABI,
      functionName: 'pending',
    })) as bigint;
    const slippageBps = Number(process.env.KEEPER_FLUSH_SLIPPAGE_BPS ?? 300);
    const minRaffleOut = minRaffleOutFor(pending, market.tokensPerQuote, market.tokenDecimals, slippageBps);
    if (minRaffleOut <= 0n) {
      return { name: 'flush', status: 'skipped', detail: 'computed minRaffleOut is zero' };
    }

    const wallet = authorityClient();
    const hash = (await wallet.writeContract({
      address: FEE_COLLECTOR_ADDRESS,
      abi: FEE_COLLECTOR_ABI,
      functionName: 'flush',
      args: [minRaffleOut],
      chain: ROBINHOOD_CHAIN as any,
      account: wallet.account,
    })) as `0x${string}`;
    await client.waitForTransactionReceipt({ hash });

    return {
      name: 'flush',
      status: 'done',
      detail: `flushed ${formatUnits(pending, 18)} WETH, min ${formatUnits(minRaffleOut, market.tokenDecimals)} RAFFLE`,
      txHash: hash,
    };
  } catch (e: any) {
    return { name: 'flush', status: 'failed', detail: e?.shortMessage || e?.message || 'flush failed' };
  }
}

/**
 * One keeper tick. Safe to call every minute from a cron: every job re-reads
 * chain state first and sends nothing when the answer is "not yet".
 */
export async function runKeeper(nowMs: number = Date.now()): Promise<KeeperResult> {
  if (!RANSOME_GAME_ADDRESS || RANSOME_GAME_ADDRESS === ZERO_ADDRESS) {
    return {
      ok: false,
      ts: nowMs,
      steps: [{ name: 'draw', status: 'failed', detail: 'RANSOME_GAME_ADDRESS not configured' }],
    };
  }

  const client = publicClient();
  let market: Market | null = null;
  try {
    market = await readMarket(client);
  } catch {
    market = null;
  }

  const steps = [
    await drawStep(client, nowMs),
    await priceStep(client, market),
    await funnelPriceStep(client, market),
    await flushStep(client, market),
  ];
  return { ok: steps.every((s) => s.status !== 'failed'), ts: nowMs, steps };
}