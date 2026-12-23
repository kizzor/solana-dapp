'use client';

import React, { useEffect, useMemo } from 'react';
import {
  WALLET_CATALOG,
  useDetectedWallets,
  isMobileBrowser,
  type DetectedWallet,
  type Eip1193Provider,
} from '@/lib/evm-wallets';
import { ROBINHOOD_CHAIN } from '@/lib/robinhood-config';

type Props = {
  open: boolean;
  onClose: () => void;
  /** Connect with the wallet the player tapped (never `window.ethereum`). */
  onPick: (provider: Eip1193Provider) => void;
  connecting?: boolean;
  error?: string | null;
};

function Mark({ mark, tint, icon }: { mark: string; tint: string; icon?: string }) {
  if (icon) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="rf-wp-icon" src={icon} alt="" width={30} height={30} />;
  }
  return (
    <span className="rf-wp-icon rf-wp-mark" style={{ background: tint }} aria-hidden="true">
      {mark}
    </span>
  );
}

function walletMark(id: string, name: string): { mark: string; tint: string } {
  const entry = WALLET_CATALOG.find((w) => w.id === id);
  if (entry) return { mark: entry.mark, tint: entry.tint };
  return { mark: (name || '?').slice(0, 1).toUpperCase(), tint: '#7C5CFF' };
}

export default function WalletPicker({ open, onClose, onPick, connecting, error }: Props) {
  const detected = useDetectedWallets();
  const detectedIds = useMemo(() => new Set(detected.map((w) => w.id)), [detected]);
  const missing = useMemo(() => WALLET_CATALOG.filter((w) => !detectedIds.has(w.id)), [detectedIds]);
  const mobile = isMobileBrowser();

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;

  const detectedRow = (wallet: DetectedWallet) => {
    const { mark, tint } = walletMark(wallet.id, wallet.name);
    return (
      <button
        key={`d-${wallet.id}`}
        type="button"
        className="rf-wp-row"
        onClick={() => onPick(wallet.provider)}
        disabled={connecting}
      >
        <Mark mark={mark} tint={tint} icon={wallet.icon} />
        <span className="rf-wp-name">{wallet.name}</span>
        <span className="rf-wp-tag">Detected</span>
      </button>
    );
  };

  return (
    <div className="rf-modal" role="presentation" onClick={onClose}>
      <div
        className="rf-modal-panel rf-wp"
        role="dialog"
        aria-modal="true"
        aria-label="Choose a wallet"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="rf-wp-head">
          <div>
            <h2 className="rf-wp-title">Connect a wallet</h2>
            <p className="rf-wp-sub">Pick the wallet you want to play with.</p>
          </div>
          <button type="button" className="rf-wp-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>

        {detected.length > 0 ? (
          <div className="rf-wp-list">{detected.map(detectedRow)}</div>
        ) : (
          <p className="rf-wp-empty">
            No wallet extension detected in this browser.
            {mobile
              ? ' Open casino.fun inside your wallet app to play on your phone.'
              : ' Install one below, then reload this page.'}
          </p>
        )}

        {missing.length > 0 && (
          <>
            <p className="rf-wp-label">{detected.length > 0 ? 'More wallets' : 'Get a wallet'}</p>
            <div className="rf-wp-list">
              {missing.map((entry) => {
                const href =
                  mobile && entry.mobile
                    ? entry.mobile(window.location.href)
                    : entry.install;
                return (
                  <a
                    key={`m-${entry.id}`}
                    className="rf-wp-row is-link"
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Mark mark={entry.mark} tint={entry.tint} />
                    <span className="rf-wp-name">{entry.name}</span>
                    <span className="rf-wp-tag is-quiet">{mobile && entry.mobile ? 'Open' : 'Install'}</span>
                  </a>
                );
              })}
            </div>
          </>
        )}

        {connecting && <p className="rf-wp-status">Waiting for your wallet…</p>}
        {error && <p className="rf-wp-error">{error}</p>}

        <p className="rf-wp-note">
          You will be asked to switch to {ROBINHOOD_CHAIN.name}. Your wallet is never asked for a
          seed phrase or a private key.
        </p>
      </div>
    </div>
  );
}
