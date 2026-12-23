'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { EvmWallet } from '@/lib/use-evm-wallet';

type ChatMsg = {
  id: string;
  from: string;
  to: string | null;
  text: string;
  ts: number;
};

const STORAGE_KEY = 'funnel-chat-messages-v1';
const BLOCKED_KEY = 'funnel-chat-blocked-v1';
const USER_KEY = 'funnel-chat-user-v1';
const CHANNEL = 'funnel-chat';

function shortAddr(s: string) {
  if (s.startsWith('0x') && s.length > 10) return `${s.slice(0, 6)}…${s.slice(-4)}`;
  return s;
}

function loadJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export default function FunnelChat({ wallet }: { wallet?: EvmWallet }) {
  const [me, setMe] = useState<string>('');
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [blocked, setBlocked] = useState<Set<string>>(new Set());
  const [input, setInput] = useState('');
  const [dmTarget, setDmTarget] = useState<string | null>(null);
  const [usersOpen, setUsersOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const bcRef = useRef<BroadcastChannel | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const usersRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!usersOpen) return;
    const onDown = (e: MouseEvent) => {
      if (usersRef.current && !usersRef.current.contains(e.target as Node)) setUsersOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [usersOpen]);

  useEffect(() => {
    let id = wallet?.address?.toLowerCase();
    if (!id) {
      id = loadJson<string>(USER_KEY, '');
      if (!id) {
        id = `anon-${Math.random().toString(36).slice(2, 8)}`;
        try { window.localStorage.setItem(USER_KEY, id); } catch {}
      }
    }
    setMe(id);
    setMessages(loadJson<ChatMsg[]>(STORAGE_KEY, []));
    setBlocked(new Set(loadJson<string[]>(BLOCKED_KEY, [])));
  }, [wallet?.address]);

  useEffect(() => {
    try {
      const bc = new BroadcastChannel(CHANNEL);
      bc.onmessage = (ev) => {
        const msg = ev.data as ChatMsg;
        if (!msg || !msg.id) return;
        setMessages((prev) => {
          if (prev.some((m) => m.id === msg.id)) return prev;
          const next = [...prev, msg];
          try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}
          return next;
        });
      };
      bcRef.current = bc;
      return () => { bc.close(); bcRef.current = null; };
    } catch {
      return;
    }
  }, []);

  useEffect(() => {
    try { window.localStorage.setItem(BLOCKED_KEY, JSON.stringify([...blocked])); } catch {}
  }, [blocked]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, dmTarget]);

  const users = useMemo(() => {
    const set = new Set<string>();
    messages.forEach((m) => { set.add(m.from); if (m.to) set.add(m.to); });
    if (me) set.add(me);
    return [...set];
  }, [messages, me]);

  const filteredUsers = useMemo(() => {
    const q = filter.toLowerCase();
    return users.filter((u) => !q || u.toLowerCase().includes(q));
  }, [users, filter]);

  const toggleBlock = (u: string) => {
    setBlocked((prev) => {
      const next = new Set(prev);
      if (next.has(u)) next.delete(u); else next.add(u);
      return next;
    });
  };

  const send = () => {
    const text = input.trim();
    if (!text || !me) return;
    if (dmTarget && blocked.has(dmTarget)) return;
    const msg: ChatMsg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from: me,
      to: dmTarget,
      text,
      ts: Date.now(),
    };
    setMessages((prev) => {
      const next = [...prev, msg];
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
    try { bcRef.current?.postMessage(msg); } catch {}
    setInput('');
  };

  const visible = messages.filter((m) => !blocked.has(m.from));
  const thread = dmTarget
    ? visible.filter(
        (m) =>
          (m.from === me && m.to === dmTarget) ||
          (m.from === dmTarget && m.to === me),
      )
    : visible.filter((m) => m.to === null);

  return (
    <div className="rf-funnel-chatwrap">
      <section className="rf-funnel-chatpanel" aria-label="Funnel chat">
        <header className="rf-funnel-chathead">
          <span className="rf-funnel-icon">💬</span>
          <strong>{dmTarget ? `DM with ${shortAddr(dmTarget)}` : 'Common room'}</strong>
          <div className="rf-funnel-users-pop" ref={usersRef}>
            <button
              type="button"
              className={`rf-funnel-status rf-funnel-users-toggle ${usersOpen ? 'is-open' : ''}`}
              onClick={() => setUsersOpen((v) => !v)}
              aria-expanded={usersOpen}
              aria-haspopup="true"
              aria-label="Show users online"
              title="Users online"
            >
              <span className="rf-funnel-dot" /> LIVE ({users.length} online) <span className="rf-funnel-caret">▾</span>
            </button>
            {usersOpen && (
              <div className="rf-funnel-usersmenu" role="menu" aria-label="Users online">
                <header className="rf-funnel-usershead">
                  <span className="rf-funnel-icon">👥</span>
                  <strong>USERS ONLINE</strong>
                </header>
                <div className="rf-funnel-userfilter">
                  <span>🔍</span>
                  <input
                    type="text"
                    placeholder="Filter"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </div>
                <ul className="rf-funnel-userlist">
                  {filteredUsers.length === 0 ? (
                    <li className="rf-funnel-userempty">No users found.</li>
                  ) : filteredUsers.map((u) => (
                    <li key={u} className={blocked.has(u) ? 'is-blocked' : ''}>
                      <button
                        type="button"
                        className={`rf-funnel-userrow ${dmTarget === u ? 'is-active' : ''}`}
                        onClick={() => {
                          setDmTarget(u === me ? null : (cur) => (cur === u ? null : u));
                          setUsersOpen(false);
                        }}
                      >
                        <span className="rf-funnel-avatar sm" style={{ background: `hsl(${u.charCodeAt(0) * 10 % 360},70%,50%)` }} />
                        <span className="rf-funnel-username">{shortAddr(u)}{u === me ? ' (you)' : ''}</span>
                        <span className="rf-funnel-userstatus">Online</span>
                        <span className="rf-funnel-vip">VIP</span>
                      </button>
                      {u !== me && (
                        <button type="button" className="rf-funnel-blockbtn" onClick={() => toggleBlock(u)}>
                          {blocked.has(u) ? 'unblock' : 'block'}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </header>

        <div className="rf-funnel-chatmsgs" ref={listRef}>
          {thread.length === 0 ? (
            <p className="rf-funnel-empty">No messages yet.</p>
          ) : (
            thread.map((m) => (
              <div key={m.id} className={`rf-funnel-chatmsg ${m.from === me ? 'is-mine' : ''}`}>
                <span className="rf-funnel-avatar sm" style={{ background: `hsl(${m.from.charCodeAt(0) * 10 % 360},70%,50%)` }} />
                <div className="rf-funnel-chatmsg-body">
                  <div className="rf-funnel-chatmsg-meta">
                    <span className="rf-funnel-chataddr">{shortAddr(m.from)}{m.from === me ? ' (you)' : ''}</span>
                    <span className="rf-funnel-chattag">Casino</span>
                  </div>
                  <div className="rf-funnel-chattext">{m.text}</div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="rf-funnel-chatcomposer">
          <button type="button" className="rf-funnel-chaticon" aria-label="Emoji">😊</button>
          <button type="button" className="rf-funnel-chaticon" aria-label="Attach">📎</button>
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') send(); }}
            placeholder="Type a message..."
            disabled={!!dmTarget && blocked.has(dmTarget)}
          />
          <button type="button" className="rf-funnel-chatsend" onClick={send} disabled={!input.trim() || (!!dmTarget && blocked.has(dmTarget))}>
            Send ✈
          </button>
        </div>
        {dmTarget && (
          <button type="button" className="rf-funnel-chatback" onClick={() => setDmTarget(null)}>
            ← common room
          </button>
        )}
      </section>
    </div>
  );
}
