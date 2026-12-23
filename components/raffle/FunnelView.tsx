'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { fmtCompact, fmtEth, type LaunchCoin } from '@/lib/launchpad-demo';
import { useFunnel } from '@/lib/use-funnel';
import { useFunnelVotes } from '@/lib/use-funnel-votes';
import FunnelChat from './FunnelChat';
import type { EvmWallet } from '@/lib/use-evm-wallet';

type Props = {
  open: boolean;
  onClose: () => void;
  coins?: LaunchCoin[];
  wallet?: EvmWallet;
};

export default function FunnelView({ open, onClose, coins = [], wallet }: Props) {
  const funnel = useFunnel(open);
  const votes = useFunnelVotes(
    open,
    wallet?.address ?? null,
    useMemo(() => coins.map((c) => c.token), [coins]),
  );
  const [busyToken, setBusyToken] = useState<string | null>(null);
  const [voteError, setVoteError] = useState<string | null>(null);

  const allCoins = useMemo(
    () => [...coins].sort((a, b) => b.mcapEth - a.mcapEth),
    [coins],
  );

  const votedCoins = useMemo(() => {
    return [...coins]
      .map((c) => {
        const key = (c.token || '').toLowerCase();
        const v = key ? votes.votes[key] ?? 0 : 0;
        return { coin: c, votes: v };
      })
      .filter((x) => x.votes > 0)
      .sort((a, b) => b.votes - a.votes);
  }, [coins, votes.votes]);

  const maxVotes = useMemo(
    () => Math.max(1, ...Object.values(votes.votes)),
    [votes.votes],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const n = (v: number) => fmtCompact(v);
  const votesLeft = Math.max(0, votes.tickets - votes.used);
  const canVoteBase = votes.live && votes.roundOpen && !!wallet?.address && votesLeft > 0;

  const castVote = async (token: string) => {
    if (!wallet) return;
    if (!wallet.address) {
      setVoteError('Connect a wallet to vote.');
      return;
    }
    setBusyToken(token);
    setVoteError(null);
    try {
      await wallet.castFunnelVote(token as `0x${string}`, 1);
      votes.refresh();
      funnel.refresh();
    } catch (e: any) {
      const msg = e?.shortMessage || e?.message || 'Vote failed';
      setVoteError(msg.length > 160 ? `${msg.slice(0, 157)}…` : msg);
    } finally {
      setBusyToken(null);
    }
  };

  return (
    <div className="rf-drawer-root" role="dialog" aria-modal="true" aria-label="Funnel view">
      <button className="rf-drawer-scrim" onClick={onClose} aria-label="Close" />
      <aside className="rf-drawer rf-funnel-view">
        <header className="rf-drawer-head rf-funnel-head">
          <div className="rf-funnel-title-row">
            <h3>FUNNEL VIEW</h3>
            <span className="rf-funnel-symbols">
              <span
                className="rf-funnel-symbol"
                title={`Prize pool: ${n(funnel.pot)} $CASINO`}
                aria-label={`Prize pool: ${n(funnel.pot)} $CASINO`}
              >
                🏆
              </span>
              <span
                className="rf-funnel-symbol"
                title={`Funnel reserve: ${n(funnel.reserve)} $CASINO`}
                aria-label={`Funnel reserve: ${n(funnel.reserve)} $CASINO`}
              >
                🌀
              </span>
              <span
                className="rf-funnel-symbol"
                title={funnel.drawing ? `$CASINO round pot: ${n(funnel.potAtStart)}` : '$CASINO round pot: not fixed yet'}
                aria-label={funnel.drawing ? `$CASINO round pot: ${n(funnel.potAtStart)}` : '$CASINO round pot: not fixed yet'}
              >
                🪙
              </span>
            </span>
          </div>
          <button className="rf-drawer-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div className="rf-funnel-columns">
          <section className="rf-funnel-col rf-funnel-voted" aria-label="Voted coins">
            <h4><span className="rf-funnel-icon">🏆</span> VOTED COINS</h4>
            {votedCoins.length === 0 ? (
              <p className="rf-funnel-empty">No votes cast yet.</p>
            ) : (
              <ul>
                {votedCoins.map(({ coin: c, votes: v }, i) => {
                  const token = c.token;
                  const key = (token || '').toLowerCase();
                  const pct = Math.round((v / maxVotes) * 100);
                  const change = c.change24h ?? 0;
                  const disabled = !canVoteBase || !token || busyToken !== null;
                  return (
                    <li key={c.id}>
                      <span className="rf-funnel-rownum">{i + 1}</span>
                      <div className="rf-funnel-votebar-wrap">
                        <span className="rf-funnel-votecount">{n(v)} votes</span>
                        <div className="rf-funnel-votebar">
                          <div className="rf-funnel-votebar-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <span className={`rf-funnel-change ${change >= 0 ? 'up' : 'down'}`}>
                          {change >= 0 ? '+' : ''}{change.toFixed(1)}%
                        </span>
                      </div>
                      <span className="rf-funnel-coinbadge">
                        <span className="rf-funnel-avatar" style={{ background: `hsl(${c.hue},70%,50%)` }} />
                        ${c.ticker}
                      </span>
                      <button
                        type="button"
                        className="rf-funnel-vote-btn"
                        disabled={disabled}
                        onClick={() => token && castVote(token)}
                      >
                        {busyToken === token ? 'Voting…' : 'VOTE'}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="rf-funnel-col rf-funnel-all" aria-label="All coins">
            <h4><span className="rf-funnel-icon">☰</span> ALL COINS</h4>
            <div className="rf-funnel-tablewrap">
              <table className="rf-funnel-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>COIN</th>
                    <th>24H VOL</th>
                    <th>PRICE</th>
                    <th>VOTES</th>
                  </tr>
                </thead>
                <tbody>
                  {allCoins.map((c, i) => {
                    const token = c.token;
                    const key = (token || '').toLowerCase();
                    const coinVotes = key ? votes.votes[key] ?? 0 : 0;
                    const disabled = !canVoteBase || !token || busyToken !== null;
                    const price = c.mcapEth > 0 ? c.mcapEth / 1_000_000_000 : 0;
                    return (
                      <tr key={c.id}>
                        <td>{i + 1}</td>
                        <td>
                          <div className="rf-funnel-coin-cell">
                            <span className="rf-funnel-avatar" style={{ background: `hsl(${c.hue},70%,50%)` }} />
                            <div>
                              <strong>${c.ticker}</strong>
                              <em>{fmtCompact(c.mcapEth)} MCAP</em>
                            </div>
                          </div>
                        </td>
                        <td>{fmtCompact(c.volume24hEth)} ETH</td>
                        <td>{fmtEth(price)}</td>
                        <td>
                          <div className="rf-funnel-votes-cell">
                            <span>{coinVotes}</span>
                            <button
                              type="button"
                              className="rf-funnel-vote-btn small"
                              disabled={disabled}
                              onClick={() => token && castVote(token)}
                            >
                              {busyToken === token ? '…' : 'VOTE'}
                            </button>
                            <svg className="rf-funnel-spark" viewBox="0 0 40 16" preserveAspectRatio="none">
                              {(c.series || []).slice(-10).map((v, idx, arr) => {
                                if (idx === 0) return null;
                                const prev = arr[idx - 1];
                                const max = Math.max(...arr, 1);
                                const min = Math.min(...arr, 0);
                                const range = max - min || 1;
                                const x1 = ((idx - 1) / (arr.length - 1)) * 40;
                                const y1 = 16 - ((prev - min) / range) * 14;
                                const x2 = (idx / (arr.length - 1)) * 40;
                                const y2 = 16 - ((v - min) / range) * 14;
                                return (
                                  <line
                                    key={idx}
                                    x1={x1}
                                    y1={y1}
                                    x2={x2}
                                    y2={y2}
                                    stroke={c.change24h >= 0 ? '#2CE6E2' : '#a855f7'}
                                    strokeWidth="1.5"
                                  />
                                );
                              })}
                            </svg>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        {voteError && <p className="rf-funnel-vote-error">{voteError}</p>}

        {(!funnel.live || funnel.error) && (
          <p className="rf-drawer-note">
            No game contracts are reachable on this chain — the figures show zero.
          </p>
        )}

        <div className="rf-funnel-bottom">
          <FunnelChat wallet={wallet} />
        </div>
      </aside>
    </div>
  );
}
