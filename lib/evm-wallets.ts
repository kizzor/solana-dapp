'use client';

import { useEffect, useState } from 'react';

/**
 * WALLET DISCOVERY — the list the connect button opens.
 *
 * Pons shows a chooser instead of firing `eth_requestAccounts` at whatever
 * `window.ethereum` happens to be, because that is the only way to support
 * more than one installed wallet (MetaMask + Phantom + Rabby all inject at
 * once, and `window.ethereum` silently picks a winner). We do the same with
 * zero dependencies:
 *
 *   · EIP-6963 — each extension announces `{ info, provider }`, we keep the
 *     provider object and talk to THAT wallet for the rest of the session.
 *   · legacy injection — `window.phantom.ethereum`, `coinbaseWalletExtension`,
 *     `window.ethereum.providers[]` (multi-injected) and the plain singleton,
 *     for wallets that never implemented 6963.
 *   · the catalog — wallets we know by name that are not installed, rendered
 *     as install links (or app deep links on a phone).
 */

export type Eip1193Provider = {
  request: (args: { method: string; params?: unknown }) => Promise<any>;
  on?: (event: string, handler: (...args: any[]) => void) => void;
  removeListener?: (event: string, handler: (...args: any[]) => void) => void;
  [flag: string]: any;
};

export type DetectedWallet = {
  /** Catalog id when we recognise the wallet, else the rdns/name. */
  id: string;
  name: string;
  /** data: URI from EIP-6963, when the wallet provides one. */
  icon?: string;
  rdns?: string;
  provider: Eip1193Provider;
  source: 'announced' | 'injected';
};

export type WalletCatalogEntry = {
  id: string;
  name: string;
  /** rdns values that mean "this is that wallet". */
  rdns: string[];
  install: string;
  /** Phone deep link into the wallet's in-app browser, when it has one. */
  mobile?: (url: string) => string;
  mark: string;
  tint: string;
};

export const WALLET_CATALOG: WalletCatalogEntry[] = [
  {
    id: 'metamask',
    name: 'MetaMask',
    rdns: ['io.metamask', 'io.metamask.mobile', 'io.metamask.flask'],
    install: 'https://metamask.io/download/',
    mobile: (url) => `https://metamask.app.link/dapp/${url.replace(/^https?:\/\//, '')}`,
    mark: 'M',
    tint: '#F6851B',
  },
  {
    id: 'phantom',
    name: 'Phantom',
    rdns: ['app.phantom', 'io.phantom'],
    install: 'https://phantom.app/download',
    mobile: (url) =>
      `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(
        typeof window !== 'undefined' ? window.location.origin : url,
      )}`,
    mark: 'P',
    tint: '#AB9FF2',
  },
  {
    id: 'coinbase',
    name: 'Coinbase Wallet',
    rdns: ['com.coinbase.wallet', 'io.coinbase'],
    install: 'https://www.coinbase.com/wallet/downloads',
    mobile: (url) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}`,
    mark: 'C',
    tint: '#0052FF',
  },
  {
    id: 'rabby',
    name: 'Rabby',
    rdns: ['io.rabby'],
    install: 'https://rabby.io/',
    mark: 'R',
    tint: '#8697FF',
  },
  {
    id: 'rainbow',
    name: 'Rainbow',
    rdns: ['me.rainbow'],
    install: 'https://rainbow.me/download',
    mark: 'R',
    tint: '#FF6B00',
  },
];

export function catalogEntry(id: string): WalletCatalogEntry | undefined {
  return WALLET_CATALOG.find((entry) => entry.id === id);
}

function catalogIdFor(rdns?: string): string | undefined {
  if (!rdns) return undefined;
  return WALLET_CATALOG.find((entry) => entry.rdns.includes(rdns))?.id ?? undefined;
}

/* ─── the one provider every write goes through ──────────────────────────── */

let activeProvider: Eip1193Provider | null = null;

export function setActiveProvider(provider: Eip1193Provider | null) {
  activeProvider = provider;
}

/**
 * The wallet the player picked. Falls back to the injected singleton so the
 * read-only/legacy paths (and a reconnect on reload) still work.
 */
export function getActiveProvider(): Eip1193Provider | null {
  if (activeProvider) return activeProvider;
  if (typeof window === 'undefined') return null;
  const w = window as any;
  const injected: Eip1193Provider | undefined = w.ethereum?.providers?.[0] ?? w.ethereum;
  if (injected) {
    activeProvider = injected;
    return injected;
  }
  return null;
}

/* ─── detection ──────────────────────────────────────────────────────────── */

function flagId(provider: Eip1193Provider): { id: string; name: string } {
  if (provider.isRabby) return { id: 'rabby', name: 'Rabby' };
  if (provider.isBraveWallet) return { id: 'brave', name: 'Brave Wallet' };
  if (provider.isRainbow || provider.isRainbowWallet) return { id: 'rainbow', name: 'Rainbow' };
  if (provider.isCoinbaseWallet || provider.isCoinbaseBrowser) return { id: 'coinbase', name: 'Coinbase Wallet' };
  if (provider.isTrust || provider.isTrustWallet) return { id: 'trust', name: 'Trust Wallet' };
  if (provider.isMetaMask) return { id: 'metamask', name: 'MetaMask' };
  if (provider.isPhantom) return { id: 'phantom', name: 'Phantom' };
  return { id: 'injected', name: 'Browser wallet' };
}

/** Providers injected without EIP-6963 (old extensions, mobile dapp browsers). */
export function legacyDetectedWallets(): DetectedWallet[] {
  if (typeof window === 'undefined') return [];
  const w = window as any;
  const out: DetectedWallet[] = [];
  const seen = new Set<Eip1193Provider>();

  const add = (provider: Eip1193Provider, fallbackName?: string) => {
    if (!provider || typeof provider.request !== 'function' || seen.has(provider)) return;
    seen.add(provider);
    const { id, name } = flagId(provider);
    out.push({
      id: fallbackName && id === 'injected' ? 'injected' : id,
      name: fallbackName && id === 'injected' ? fallbackName : name,
      provider,
      source: 'injected',
    });
  };

  if (w.phantom?.ethereum) add(w.phantom.ethereum);
  if (w.coinbaseWalletExtension) add(w.coinbaseWalletExtension);
  if (w.rabby) add(w.rabby);

  const ethereum: Eip1193Provider | undefined = w.ethereum;
  if (ethereum) {
    const list: Eip1193Provider[] = Array.isArray(ethereum.providers) && ethereum.providers.length
      ? ethereum.providers
      : [ethereum];
    for (const provider of list) add(provider);
  }
  return out;
}

type AnnounceDetail = {
  info?: { uuid?: string; name?: string; icon?: string; rdns?: string };
  provider?: Eip1193Provider;
};

/**
 * The installed wallets, live. Announcements arrive asynchronously (a slow
 * extension can announce after we asked), so this state grows after mount —
 * which is why the picker must never be built from a one-shot snapshot.
 */
export function useDetectedWallets(): DetectedWallet[] {
  const [wallets, setWallets] = useState<DetectedWallet[]>([]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const announced = new Map<string, DetectedWallet>();

    const publish = () => {
      const merged = new Map<string, DetectedWallet>();
      for (const wallet of legacyDetectedWallets()) merged.set(wallet.id, wallet);
      for (const wallet of announced.values()) merged.set(wallet.id, wallet);
      // A wallet that announces is also the `window.ethereum` singleton; once
      // something announced, a generic "Browser wallet" row is a duplicate.
      if (announced.size > 0) merged.delete('injected');
      setWallets([...merged.values()]);
    };

    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<AnnounceDetail>).detail;
      if (!detail?.provider || typeof detail.provider.request !== 'function') return;
      const rdns = detail.info?.rdns;
      const id = catalogIdFor(rdns) ?? rdns ?? detail.info?.name?.toLowerCase() ?? 'wallet';
      announced.set(id, {
        id,
        name: detail.info?.name ?? catalogEntry(id)?.name ?? 'Wallet',
        icon: detail.info?.icon,
        rdns,
        provider: detail.provider,
        source: 'announced',
      });
      publish();
    };

    const ask = () => window.dispatchEvent(new Event('eip6963:requestProvider'));

    publish();
    window.addEventListener('eip6963:announceProvider', onAnnounce as EventListener);
    ask();
    // Extensions that wake up late: one more sweep, and one when the tab
    // regains focus (the extension's background page may have been asleep).
    const timer = window.setTimeout(ask, 400);
    window.addEventListener('focus', ask);

    return () => {
      window.removeEventListener('eip6963:announceProvider', onAnnounce as EventListener);
      window.removeEventListener('focus', ask);
      window.clearTimeout(timer);
    };
  }, []);

  return wallets;
}

/** True on phones/tablets with no extension installed — deep links apply. */
export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}
