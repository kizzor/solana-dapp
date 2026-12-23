/**
 * The funnel coin vote, read from chain.
 *
 * Voters are wallets that minted CASINO tickets for the open round: every
 * ticket is one vote, cast for one coin. Each vote liquidates $0.25 of that
 * coin when the round starts, before draw 1.
 *
 * Everything returns zero/false when the funnel market or the game is not
 * reachable.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { evmPublicClient } from './evm-client';
import {
  FUNNEL_MARKET_ADDRESS,
  RANSOME_GAME_ADDRESS,
} from './robinhood-config';
import { RANSOME_GAME_ABI } from './game-abi';
import { FUNNEL_MARKET_ABI } from './funnel-abi';
import { CABINET_LIVE } from './use-raffle-chain';

const ZERO = '0x0000000000000000000000000000000000000000';
const POLL_MS = 20_000;

export const FUNNEL_VOTES_LIVE =
  CABINET_LIVE && FUNNEL_MARKET_ADDRESS.toLowerCase() !== ZERO;

export type FunnelVotesState = {
  live: boolean;
  loading: boolean;
  error: string | null;
  /** The open round (accepts mints and votes now). */
  sessionId: number;
  /** Draws made in the open round (0 while it waits to start). */
  drawCount: number;
  /** The open round's vote is still open (draws have not started). */
  roundOpen: boolean;
  /** Tickets this wallet minted for the open round = total votes it may cast. */
  tickets: number;
  /** Votes this wallet has already cast for the open round. */
  used: number;
  /** token (lowercase) => votes cast for the open round. */
  votes: Record<string, number>;
  /** token (lowercase) => CASINO amount held by the funnel (formatted number). */
  reserves: Record<string, number>;
  /** The open round's vote has been settled. */
  settled: boolean;
  refresh: () => void;
};

const EMPTY: Omit<FunnelVotesState, 'live' | 'loading' | 'error' | 'refresh'> = {
  sessionId: 0,
  drawCount: 0,
  roundOpen: false,
  tickets: 0,
  used: 0,
  votes: {},
  reserves: {},
  settled: false,
};

async function readState(wallet: string | null, tokens: `0x${string}`[]) {
  const read = (address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
    (evmPublicClient as any).readContract({ address, abi, functionName, args }) as Promise<any>;

  const sessionIdRaw = await read(RANSOME_GAME_ADDRESS, RANSOME_GAME_ABI, 'openSessionId');
  const [session, started] = (await Promise.all([
    read(RANSOME_GAME_ADDRESS, RANSOME_GAME_ABI, 'getSession', [sessionIdRaw]),
    read(RANSOME_GAME_ADDRESS, RANSOME_GAME_ABI, 'isRoundStarted', [sessionIdRaw]),
  ])) as [readonly [bigint, number, boolean, bigint, readonly number[]], boolean];
  const drawCount = Number(session?.[1] ?? 0);
  const sessionId = Number(sessionIdRaw);

  const tickets = wallet
    ? Number(
        await read(RANSOME_GAME_ADDRESS, RANSOME_GAME_ABI, 'roundTickets', [sessionIdRaw, wallet]),
      )
    : 0;
  const used = wallet
    ? Number(
        await read(FUNNEL_MARKET_ADDRESS, FUNNEL_MARKET_ABI, 'usedVotes', [sessionIdRaw, wallet]),
      )
    : 0;
  const settled = Boolean(
    await read(FUNNEL_MARKET_ADDRESS, FUNNEL_MARKET_ABI, 'roundSettled', [sessionIdRaw]),
  );

  const votes: Record<string, number> = {};
  const reserves: Record<string, number> = {};
  await Promise.all(
    tokens.map(async (token) => {
      const key = token.toLowerCase();
      const [v, r] = (await Promise.all([
        read(FUNNEL_MARKET_ADDRESS, FUNNEL_MARKET_ABI, 'votes', [sessionIdRaw, token]),
        read(FUNNEL_MARKET_ADDRESS, FUNNEL_MARKET_ABI, 'coinReserve', [token]),
      ])) as [bigint, bigint];
      votes[key] = Number(v);
      reserves[key] = Number(r) / 1e18;
    }),
  );

  return {
    sessionId,
    drawCount,
    roundOpen: !started && !settled,
    tickets,
    used,
    votes,
    reserves,
    settled,
  };
}

export function useFunnelVotes(
  enabled: boolean,
  wallet: string | null,
  tokenList: Array<string | undefined>,
): FunnelVotesState {
  const [state, setState] = useState(EMPTY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const tokens = tokenList.filter(
    (t): t is `0x${string}` => typeof t === 'string' && t.toLowerCase() !== ZERO,
  );
  // Stable key so the effect does not re-run on every render because of a new array.
  const tokensKey = tokens.join(',');

  const refresh = useCallback(() => {
    if (!FUNNEL_VOTES_LIVE || !enabled || !tokensKey) return;
    setLoading(true);
    readState(wallet, tokensKey.split(',') as `0x${string}`[])
      .then((next) => {
        if (!alive.current) return;
        setState(next);
        setError(null);
      })
      .catch((e: any) => {
        if (!alive.current) return;
        setError(e?.shortMessage || e?.message || 'Could not read the coin vote');
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });
  }, [enabled, wallet, tokensKey]);

  useEffect(() => {
    alive.current = true;
    if (!FUNNEL_VOTES_LIVE || !enabled || !tokensKey) return () => { alive.current = false; };
    refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [enabled, refresh, tokensKey]);

  return { live: FUNNEL_VOTES_LIVE, loading, error, ...state, refresh };
}
