'use client';

import React, { useEffect, useMemo, useState } from 'react';
import CarnivalSlotMachine, { type MachineTicket } from '@/components/CarnivalSlotMachine';
import { USDG_ADDRESS, X_TOKEN_ADDRESS } from '@/lib/robinhood-config';
import type { EvmWallet } from '@/lib/use-evm-wallet';
import { useCabinetGame } from '@/lib/use-raffle-chain';
import { boardNumbers } from '@/lib/raffle-game';

/**
 * THE CABINET — the slot machine as the launchpad's side B.
 *
 * `CarnivalSlotMachine` is presentation only (411 lines, no chain imports); this
 * component is the adapter. With both core contracts deployed it reads the
 * real round, the real drawn list and the real prize reserve, mints tickets
 * against `RansomeGame` and claims through it (see `lib/use-raffle-chain.ts`
 * for the prop → contract table). With no addresses set it falls back to the
 * local SIMULATION clock and no button can move value — the boundary §6.18.12
 * draws.
 *
 * Two constraints worth keeping in view while reading this file:
 *   · a ticket's board is generated COLD (no number already on the wall) or the
 *     mint reverts; and
 *   · the contract stores only `gridHash`, so the boards live in this browser —
 *     a claim needs the reveal, and the reveal is local.
 */

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const RAFFLE_RAIL_ON = X_TOKEN_ADDRESS !== ZERO_ADDRESS;
const USDG_RAIL_ON = USDG_ADDRESS !== ZERO_ADDRESS;
// The fee faucet exists only on the local harness (§6.67): without it a fresh
// browser wallet holds 0 X_TEST and 0 ETH, so the Mint button can only fail.
const LOCAL_FAUCET = process.env.NEXT_PUBLIC_LOCAL_FAUCET === 'true';

const DEMO_ROUND_LENGTH = 59; // seconds per draw on the demo clock
const DEMO_TICKET_COUNT = 59; // draws per round

/* ── the simulation clock (only used when the game is not deployed) ─────── */

function useDemoRound() {
  const [pool] = useState<number[]>(() => Array.from({ length: 90 }, (_, i) => i + 1));
  const [drawn, setDrawn] = useState<number[]>([]);
  const [countdown, setCountdown] = useState(DEMO_ROUND_LENGTH);
  const [sessionSecs, setSessionSecs] = useState(0);
  const [round, setRound] = useState(1284);

  React.useEffect(() => {
    let clock = 0;
    const t = setInterval(() => {
      clock += 1;
      setSessionSecs(clock);
      setCountdown((c) => {
        if (c > 1) return c - 1;
        setDrawn((d) => {
          const next = [...d, pool.shift() ?? 1];
          if (next.length >= DEMO_TICKET_COUNT) {
            setRound((r) => r + 1);
            setSessionSecs(0);
            clock = 0;
            return [];
          }
          return next;
        });
        return DEMO_ROUND_LENGTH;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [pool]);

  return { round, countdown, sessionSecs, drawn };
}

/**
 * A preview board of 15 numbers, deterministic per seed.
 *
 * This used to be a `while (out.length < 15)` loop around an LCG written for
 * 32-bit integers (`v = (v * 1103515245 + 12345) % 90`). In doubles that
 * multiply overflows 2^53, the state collapses into the two-value cycle
 * {61, 16} for every seed, and the loop can never reach 15 numbers — it spins
 * forever and freezes the tab the instant the cabinet opens. Shuffle 1–90 with
 * a 32-bit PRNG instead: bounded work, no reachability assumption.
 */
function demoBoard(seed: number): number[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pool = Array.from({ length: 90 }, (_, i) => i + 1);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 15).sort((a, b) => a - b);
}

/* ── props ─────────────────────────────────────────────────────────────── */

type Props = {
  jackpotUsd: number;
  wallet: EvmWallet;
  onConnect: () => void;
  onClose: () => void;
  /** ticket counts for the parked trigger (§6.66) */
  onStatus?: (status: { tickets: number; claimable: number }) => void;
};

export default function CabinetView({
  jackpotUsd,
  wallet,
  onConnect,
  onClose,
  onStatus,
}: Props) {
  const game = useCabinetGame(wallet);
  const demo = useDemoRound();

  const live = game.live;

  /* round / clock / drawn — the chain when it exists, the demo otherwise */
  const round = live ? Number(game.session?.id ?? 0) : demo.round;
  const drawn = live ? game.session?.drawn ?? [] : demo.drawn;
  const countdown = live ? game.countdown : demo.countdown;
  const sessionSecs = live ? game.sessionSecs : demo.sessionSecs;
  const currentNum = drawn.length ? drawn[drawn.length - 1] : null;
  const prevNum = drawn.length > 1 ? drawn[drawn.length - 2] : null;
  const pot = live ? game.potUsd : jackpotUsd;

  /* tickets — real ones from the store, or two static preview boards */
  const tickets: MachineTicket[] = useMemo(() => {
    if (live) {
      return game.tickets.map((t) => {
        const top = t.claims[0];
        return {
          id: t.deviceId,
          serial: `#${t.deviceId}`,
          numbers: boardNumbers(t.board),
          matched: t.matched,
          win: t.claims.length > 0,
          claimable: t.claims.length > 0,
          prizeLabel: top ? top.label : undefined,
          payout: top ? top.usd : undefined,
          splitWith: top ? top.splitWith : undefined,
        } satisfies MachineTicket;
      });
    }
    return [1337, 90210].map((seed, i) => {
      const numbers = demoBoard(seed);
      return {
        id: i + 1,
        serial: `DEMO-${i + 1}`,
        numbers,
        matched: numbers.filter((n) => drawn.includes(n)),
        win: false,
        claimable: false,
      } satisfies MachineTicket;
    });
  }, [live, game.tickets, drawn]);

  // The trigger outside this drawer shows what is inside it. Report on every
  // change so a mint or a fresh draw lands on the button while it is parked.
  const ticketCount = tickets.length;
  const claimableCount = live ? game.claimableCount : 0;
  useEffect(() => {
    onStatus?.({ tickets: ticketCount, claimable: claimableCount });
  }, [onStatus, ticketCount, claimableCount]);

  const brickShares = useMemo(
    () => [500, 500, 500, 500, 1950, 1950, 4000].map((bps) => (pot * bps) / 10_000),
    [pot],
  );

  const price = 0.5;
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [faucetNote, setFaucetNote] = useState<string | null>(null);
  const onFaucet = async () => {
    if (!wallet.address) return onConnect();
    setFaucetBusy(true);
    setFaucetNote(null);
    try {
      await wallet.claimTestXFaucet();
      setFaucetNote('Test CASINO tokens and gas ETH are in the wallet — mint away.');
    } catch (e) {
      setFaucetNote(e instanceof Error ? e.message : 'The local faucet failed');
    } finally {
      setFaucetBusy(false);
    }
  };
  const tokenPriceKnown = wallet.tokenPriceInUsd > 0n;
  // One button, so the rail is picked rather than chosen: CASINO when its price
  // is set on chain, USDG otherwise. The button's title says which one.
  const raffleRail = RAFFLE_RAIL_ON && tokenPriceKnown;
  const rail: 'CASINO' | 'USDG' = raffleRail ? 'CASINO' : 'USDG';
  const mintReady = raffleRail || USDG_RAIL_ON;

  const announcement =
    faucetNote ??
    game.error ??
    game.note ??
    (!live
      ? 'Local clock, no wallet, no payouts. Play switches on when the game address is set.'
      : game.claimableCount > 0
        ? `${game.claimableCount} win${game.claimableCount === 1 ? '' : 's'} reserved — press COLLECT.`
        : null);

  const onClaim = (id: number) => {
    if (!live) return;
    const t = game.tickets.find((x) => x.deviceId === id);
    const claim = t?.claims[0];
    if (!claim) return;
    game.claim(id, claim.winType);
  };

  /** The machine's VAULT CLAIMS key: pay the first claim reserved in this browser. */
  const claimFirst = () => {
    const t = game.tickets.find((x) => x.claims.length > 0);
    if (t) game.claim(t.deviceId, t.claims[0].winType);
    else onClose();
  };

  return (
    <div className="rf-cabinet">
      <div className={`rf-cabinet-banner ${live ? 'is-live' : ''}`}>
        <div className="rf-cabinet-flag">
          <strong>{live ? 'LIVE' : 'SIMULATION'}</strong>
          <span>
            {live
              ? game.loading && !game.session
                ? 'Reading the deployed game…'
                : 'Boards are generated cold and saved in this browser.'
              : 'Local clock, no wallet, no payouts.'}
          </span>
        </div>

        {/* local harness only: hand the connected wallet gas + Test X */}
        {LOCAL_FAUCET && (
          <button
            className="rf-cta is-small is-ghost"
            onClick={onFaucet}
            disabled={faucetBusy}
            title={
              wallet.address
                ? 'Local harness only: 25,000 X_TEST + 5 gas ETH, paid from the node itself'
                : 'Connect a wallet first — the faucet pays the connected address'
            }
          >
            {faucetBusy ? 'Funding…' : wallet.address ? 'Get test CASINO' : 'Connect for test CASINO'}
          </button>
        )}

        {/* one action beside LIVE: mint one raffle on whichever rail is funded */}
        <button
          className="rf-cta is-small"
          onClick={() => (wallet.address ? game.mint(1, rail) : onConnect())}
          disabled={!!wallet.address && (!live || game.busy !== null || !mintReady)}
          title={
            !live
              ? 'RANSOME_GAME_ADDRESS is unset — there is nothing to mint against'
              : mintReady
                ? `One ticket on the ${rail} rail · boards are made from numbers not yet called`
                : 'Neither rail is configured on this deployment'
          }
        >
          {game.busy === 'mint'
            ? 'Minting…'
            : wallet.address
              ? `Mint ticket · $${price.toFixed(2)}`
              : 'Mint ticket'}
        </button>
      </div>

      <div className="rf-cabinet-body">
        <div className="rf-cabinet-stage">
          <CarnivalSlotMachine
            round={round}
            currentNum={currentNum}
            prevNum={prevNum}
            countdown={countdown}
            sessionSecs={sessionSecs}
            preGameSecs={0}
            tickets={tickets}
            onClaim={onClaim}
            vaultTotal={pot}
            claimableCount={live ? game.claimableCount : 0}
            claimableTotal={live ? game.claimableUsd : 0}
            brickShares={brickShares}
            lastWin={0}
            credits={0}
            bet={10}
            onOpenVault={claimFirst}
            announcement={announcement}
            onTerminate={onClose}
            onSpin={live ? () => game.refresh() : undefined}
            onMaxBet={undefined}
            onCoin={undefined}
          />
        </div>

      </div>
    </div>
  );
}
