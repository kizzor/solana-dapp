'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useEvmWallet } from '@/lib/use-evm-wallet';
import { DEMO_JACKPOT_USD } from '@/lib/launchpad-demo';
import { useRafflePot } from '@/lib/use-raffle-chain';
import { useLaunchpad } from '@/lib/use-launchpad';
import AppBar, { type LaunchView } from './AppBar';
import BoardView from './BoardView';
import CoinView from './CoinView';
import CreateView from './CreateView';
import PortfolioView from './PortfolioView';
import PerpsView from './PerpsView';
import LockPanel from './LockPanel';
import CabinetView from './CabinetView';
import FunnelView from './FunnelView';
import PlayRaffleTray, { type TrayStatus } from './PlayRaffleTray';
import WalletPicker from './WalletPicker';

export default function RaffleApp() {
  const wallet = useEvmWallet();
  const launch = useLaunchpad(wallet.address);
  // The one number that lives in the header in both modes (§6.11.2). Read from
  // the vault when the core contracts exist; the preview figure is only shown
  // when there is no chain to read.
  const pot = useRafflePot();
  const jackpotUsd = pot.live ? pot.usd : DEMO_JACKPOT_USD;
  const [view, setView] = useState<LaunchView>('board');
  const [coinId, setCoinId] = useState<string | null>(null);
  const [lockOpen, setLockOpen] = useState(false);
  const [funnelOpen, setFunnelOpen] = useState(false);
  const [cabinetOpen, setCabinetOpen] = useState(false);
  // What the cabinet reports while it is parked behind the trigger (§6.66).
  const [trayStatus, setTrayStatus] = useState<TrayStatus | null>(null);
  // The board's rail owns the tray above 900px; the host outside `main` owns it
  // below that. Only the visible copy mounts a cabinet, so the chain is read once.
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 900px)');
    const sync = () => setCompact(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  // Every connect entry point opens the chooser — the header, the cabinet, the
  // coin page, the lock panel. Firing `eth_requestAccounts` straight at
  // `window.ethereum` is what made the button look dead with several wallets.
  const [pickerOpen, setPickerOpen] = useState(false);
  const openPicker = useCallback(() => setPickerOpen(true), []);

  const coin = launch.coinById(coinId);
  // The board renders its own tray in the 232px rail; every OTHER view (a coin
  // page, portfolio, perps, create) used to have no PLAY RAFFLE trigger at all,
  // so the machine was unreachable from there. One component, one state
  // (`cabinetOpen`) — mounted here only when the board is not on screen.
  const offBoard = !!coin || view !== 'board';

  const openCoin = useCallback((id: string) => {
    setCoinId(id);
    setView('board');
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  useEffect(() => {
    document.title = 'casino.fun — trade the coin, play the draw';
  }, []);

  // Close the chooser only once the wallet actually produced an address — a
  // rejected prompt must leave the list up so the player can pick again.
  useEffect(() => {
    if (wallet.address) setPickerOpen(false);
  }, [wallet.address]);

  const goView = useCallback((v: LaunchView) => {
    setCoinId(null);
    setCabinetOpen(false);
    setView(v);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  // The cabinet lives in the board's tray (§6.28) — the same element in the
  // same place on every view, so there is no second surface to keep in sync.
  const renderCabinet = useCallback(
    (close: () => void) => (
      <CabinetView
        jackpotUsd={jackpotUsd}
        wallet={wallet}
        onConnect={openPicker}
        onClose={close}
        onStatus={setTrayStatus}
      />
    ),
    [jackpotUsd, wallet, openPicker],
  );

  // The copy that cannot be seen mounts nothing; this keeps exactly one
  // `CabinetView` (one chain poll, one clock) alive on every breakpoint.
  const noCabinet = useCallback(() => null, []);
  const boardTrayActive = !offBoard && !compact;

  return (
    <div className="rf-app">
      <div className="rf-glow" aria-hidden="true" />

      <AppBar
        view={view}
        onView={goView}
        wallet={wallet.address}
        connecting={wallet.connecting}
        onConnect={openPicker}
        onDisconnect={wallet.disconnect}
      />

      <main className="rf-main">
        {coin ? (
          <CoinView
            coin={coin}
            onBack={() => setCoinId(null)}
            walletConnected={!!wallet.address}
            onConnect={openPicker}
            live={launch.live}
            busy={launch.busy}
            error={launch.error}
            wallet={wallet.address}
            onClaimCreator={launch.claimCreator}
            onGraduate={launch.graduate}
            onBuy={launch.buy}
            onSell={launch.sell}
          />
        ) : view === 'portfolio' ? (
          <PortfolioView
            coins={launch.coins}
            live={launch.live}
            wallet={wallet.address}
            lockedAmount={wallet.lockedXAmount}
            lockEligible={wallet.isLockEligible}
            isUnbonding={wallet.isUnbonding}
            onConnect={openPicker}
            onOpenLock={() => setLockOpen(true)}
            onOpenCoin={openCoin}
            onOpenCabinet={() => {
              setView('board');
              setCabinetOpen(true);
              window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
            }}
          />
        ) : view === 'perps' ? (
          <PerpsView wallet={wallet.address} />
        ) : view === 'create' ? (
          <CreateView
            wallet={wallet.address}
            onConnect={openPicker}
            live={launch.live}
            busy={launch.busy}
            error={launch.error}
            onCreate={launch.createCoin}
            onLaunched={openCoin}
          />
        ) : (
          <BoardView
            coins={launch.coins}
            onOpen={openCoin}
            onLaunch={() => goView('create')}
            cabinetOpen={cabinetOpen}
            onCabinetChange={setCabinetOpen}
            renderCabinet={boardTrayActive ? renderCabinet : noCabinet}
            trayStatus={trayStatus}
            live={launch.live}
            error={launch.error}
            onOpenFunnel={() => setFunnelOpen(true)}
          />
        )}
      </main>

      <footer className="rf-foot">
        <span>casino.fun — the board is the venue, the cabinet is side B.</span>
        <span>
          59 draws · numbers 1–90 · the jackpot is funded by 30 of every 100 bps of the platform fee,
          never printed as 100%
        </span>
      </footer>

      {/* mobile-only bottom nav mirroring pump.fun */}
      <nav className="rf-mobilenav" aria-label="Mobile navigation">
        <button
          className={`rf-mobilenav-btn ${view === 'board' && !coinId ? 'is-on' : ''}`}
          onClick={() => goView('board')}
          aria-label="Home"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 11l9-8 9 8" /><path d="M5 10v10h14V10" /></svg>
        </button>
        <button
          className={`rf-mobilenav-btn ${view === 'perps' ? 'is-on' : ''}`}
          onClick={() => goView('perps')}
          aria-label="Perps"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 3" /></svg>
        </button>
        {/* the phone's PLAY RAFFLE button — the same drawer the desktop rail
            opens, in the middle of the thumb arc instead of a floating slab */}
        <button
          className={`rf-mobilenav-btn rf-mobilenav-play ${cabinetOpen ? 'is-on' : ''}`}
          onClick={() => {
            if (view !== 'board') goView('board');
            setCabinetOpen(true);
          }}
          aria-label="Play casino: open the slot cabinet"
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="3.2" /><path d="M7.4 9.2h1.5M11.2 9.2h1.6M15.1 9.2h1.5" /><path d="M8.2 15h7.6" /></svg>
          <span>PLAY</span>
        </button>
        <button
          className={`rf-mobilenav-btn ${view === 'create' ? 'is-on' : ''}`}
          onClick={() => goView('create')}
          aria-label="Create"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" /></svg>
        </button>
        <button
          className={`rf-mobilenav-btn ${view === 'portfolio' ? 'is-on' : ''}`}
          onClick={() => goView('portfolio')}
          aria-label="Activity"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 19V5M4 19h16M8 15v-4M12 15V9M16 15v-6" /></svg>
        </button>
      </nav>

      <FunnelView
        open={funnelOpen}
        onClose={() => setFunnelOpen(false)}
        coins={launch.coins}
        wallet={wallet}
      />

      <LockPanel
        open={lockOpen}
        onClose={() => setLockOpen(false)}
        wallet={wallet.address}
        onConnect={openPicker}
        lockedAmount={wallet.lockedXAmount}
        xBalance={wallet.xBalance}
        lockEligible={wallet.isLockEligible}
        requiredLock={wallet.requiredLock}
        isUnbonding={wallet.isUnbonding}
        unlockTimestamp={wallet.unlockTimestamp}
        onLock={wallet.lockXTokens}
        onUnlock={wallet.initiateUnlockX}
        onWithdraw={wallet.withdrawX}
        yieldBalance={wallet.yieldBalance}
        onClaimYield={wallet.claimYield}
      />

      {/* One tray, one place. The board also draws its own copy inside its
          rail, but that copy sits in `.rf-main`'s z-index: 1 stack and so on a
          phone can never be painted — or tapped — above the sticky header
          (§6.64). The host outside `main` carries the phone button; CSS shows
          exactly one of the two at any width. */}
      <div className={`rf-tray-host ${offBoard ? '' : 'is-board'}`}>
        <PlayRaffleTray
          open={cabinetOpen}
          onOpenChange={setCabinetOpen}
          renderCabinet={boardTrayActive ? noCabinet : renderCabinet}
          status={trayStatus}
        />
      </div>

      <WalletPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onPick={wallet.connect}
        connecting={wallet.connecting}
        error={wallet.connectError}
      />
    </div>
  );
}
