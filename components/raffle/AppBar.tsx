'use client';

import React from 'react';
import { shortAddr } from '@/lib/launchpad-demo';

export type LaunchView = 'board' | 'perps' | 'portfolio' | 'create';

type Props = {
  view: LaunchView;
  onView: (v: LaunchView) => void;
  wallet: string | null;
  connecting: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
};

const NAV: { id: LaunchView; label: string }[] = [
  { id: 'board', label: 'Board' },
  { id: 'perps', label: 'Perps' },
  { id: 'portfolio', label: 'Portfolio' },
  { id: 'create', label: 'Create' },
];

export default function AppBar({
  view,
  onView,
  wallet,
  connecting,
  onConnect,
  onDisconnect,
}: Props) {
  return (
    <header className="rf-bar">
      <div className="rf-bar-inner">
        <button className="rf-brand" onClick={() => onView('board')} aria-label="casino.fun board">
          <img className="rf-brand-logo" src="/casino-logo.jpg" alt="casino.fun" />
        </button>

        <nav className="rf-nav" aria-label="Launchpad">
          {NAV.map((n) => (
            <button
              key={n.id}
              className={`rf-nav-btn ${view === n.id ? 'is-on' : ''}`}
              onClick={() => onView(n.id)}
              aria-current={view === n.id ? 'page' : undefined}
            >
              {n.label}
            </button>
          ))}
        </nav>

        <div className="rf-bar-right">
          {wallet ? (
            <button className="rf-wallet is-on" onClick={onDisconnect} title="Disconnect">
              <span className="rf-wallet-dot" aria-hidden="true" />
              {shortAddr(wallet)}
            </button>
          ) : (
            <button className="rf-wallet" onClick={onConnect} disabled={connecting}>
              {connecting ? 'Connecting…' : 'Connect'}
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
