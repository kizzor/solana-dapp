/**
 * The funnel and the round pot, read from chain.
 *
 * `RansomeVault.funnelReserve` holds the trapped trading fees, released into
 * the pot at `startRound` (before draw 1). `RansomeGame.roundPot()` returns the
 * round's final pot (0 while the round waits), the live prize pool, the funnel
 * and the mints held for the next round. `roundMintedX(openSession)` says how
 * much has been minted for the open round.
 *
 * Everything returns zero when the game contracts are not reachable.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { formatUnits } from 'viem';
import { evmPublicClient } from './evm-client';
import { RANSOME_GAME_ADDRESS } from './robinhood-config';
import { RANSOME_GAME_ABI } from './game-abi';
import { CABINET_LIVE } from './use-raffle-chain';

const POLL_MS = 20_000;

const num = (v: bigint) => Number(formatUnits(v, 18));

export type FunnelState = {
  live: boolean;
  loading: boolean;
  error: string | null;
  /** CASINO held in the funnel, released into the pot at round start */
  reserve: number;
  /** CASINO the pot holds right now */
  pot: number;
  /** CASINO minted for the open round */
  minted: number;
  /** CASINO mints held for the next round (not in the drawing pot yet) */
  pendingMints: number;
  /** The final pot of the current round; 0 while the round waits */
  potAtStart: number;
  /** True once the round's draws have started */
  drawing: boolean;
  /** The session that accepts mints and votes now */
  openSessionId: number;
  refresh: () => void;
};

const EMPTY: Omit<FunnelState, 'live' | 'loading' | 'error' | 'refresh'> = {
  reserve: 0,
  pot: 0,
  minted: 0,
  pendingMints: 0,
  potAtStart: 0,
  drawing: false,
  openSessionId: 0,
};

async function readFunnel() {
  const read = (functionName: string, args: readonly unknown[] = []) =>
    (evmPublicClient as any).readContract({
      address: RANSOME_GAME_ADDRESS,
      abi: RANSOME_GAME_ABI,
      functionName,
      args,
    });

  const [sessionRaw, openRaw] = (await Promise.all([
    read('currentSessionId'),
    read('openSessionId'),
  ])) as [bigint, bigint];
  const [drawing, pot, minted] = (await Promise.all([
    read('isDrawing', [sessionRaw]),
    read('roundPot'),
    read('roundMintedX', [openRaw]),
  ])) as [boolean, readonly [bigint, bigint, bigint, bigint], bigint];

  return {
    reserve: num(pot[2]),
    pot: num(pot[1]),
    potAtStart: num(pot[0]),
    pendingMints: num(pot[3]),
    minted: num(minted),
    drawing: Boolean(drawing),
    openSessionId: Number(openRaw ?? sessionRaw),
  };
}

export function useFunnel(enabled = true): FunnelState {
  const [state, setState] = useState(EMPTY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(() => {
    if (!CABINET_LIVE || !enabled) return;
    setLoading(true);
    readFunnel()
      .then((next) => {
        if (!alive.current) return;
        setState(next);
        setError(null);
      })
      .catch((e: any) => {
        if (!alive.current) return;
        setError(e?.shortMessage || e?.message || 'Could not read the funnel');
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });
  }, [enabled]);

  useEffect(() => {
    alive.current = true;
    if (!CABINET_LIVE || !enabled) return () => { alive.current = false; };
    refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [enabled, refresh]);

  return { live: CABINET_LIVE, loading, error, ...state, refresh };
}
