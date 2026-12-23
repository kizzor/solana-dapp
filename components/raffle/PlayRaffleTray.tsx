'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * THE PLAY CASINO BUTTON — one button, and the cabinet behind it.
 *
 * Closed, it is a labelled button: a reels glyph, "PLAY CASINO", the seconds to
 * the next draw, and the draw clock filling a 2px rail along its bottom edge.
 * On a desktop it stands in the board's right rail; on a tablet it floats in the
 * bottom-right corner; on a phone it floats just above the bottom nav, which
 * carries the same button in the middle of the thumb arc (§6.62: hiding the
 * labelled button on phones read as "there is no PLAY CASINO here").
 *
 * Open, it is a drawer: a right-hand panel on a desktop, the whole screen on a
 * phone. No modal, no second URL — the same element either way (§6.11.2 is about
 * one venue, not one window).
 *
 * §6.66 — the drawer is never "closed", only minimized. Closing it used to
 * unmount `CabinetView`, which threw away every bit of browser-local state the
 * machine keeps (the rolled list, torn strips, the round's banked win) and made
 * a player who glanced at the board lose their tickets. The X, Escape and the
 * machine's TERMINATE key now park the drawer instead: the same element stays
 * mounted under `.is-parked` (display: none), and the trigger becomes a summary
 * of what is waiting inside — tickets in play, and how many are claimable.
 *
 * DETACH (§6.68) — the header's detach key moves the SAME element into a
 * Picture-in-Picture window (`documentPictureInPicture.requestWindow`). That
 * window is a real top-level browser window: it floats above the site and above
 * other apps, keeps running while the page sits behind it or the player switches
 * to another tab, and is dragged/resized by the OS. The machine is not copied —
 * it is portalled whole, so tickets, reels and state survive the move, and
 * "bring back" (§or closing the popup) returns it to the drawer. The API is
 * Chromium-only; everywhere else the key is not drawn and the drawer is the
 * cabinet, exactly as before.
 *
 * The clock and the fill are local: this is the storefront's window, not a chain
 * read. The machine behind the drawer is what reads the chain.
 */

const CYCLE = 59; // seconds between draws on the demo clock
const DETACH_AT = '(max-width: 900px)'; // the drawer goes full-screen below this

export type TrayStatus = {
  /** tickets the machine holds for this browser, torn ones excluded */
  tickets: number;
  /** winning tickets sitting uncollected right now */
  claimable: number;
};

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** the cabinet; `minimize` parks the drawer without unmounting it */
  renderCabinet: (minimize: () => void) => React.ReactNode;
  /** live ticket counts, reported by the mounted cabinet */
  status?: TrayStatus | null;
};

/** The slice of the Document Picture-in-Picture API this component uses. */
type PiPWindowApi = {
  requestWindow?: (options?: { width?: number; height?: number }) => Promise<Window>;
};

export default function PlayRaffleTray({ open, onOpenChange, renderCabinet, status }: Props) {
  // One tick counter: the fill and the draw glow are derived from it, so a
  // re-render can never leave them disagreeing.
  const [ticks, setTicks] = useState(0);
  const [detached, setDetached] = useState(false);
  // Once the drawer has been opened it stays mounted for the rest of the visit.
  const [mounted, setMounted] = useState(open);
  // The floating window, when the cabinet has been detached into one.
  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const [canDetach, setCanDetach] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setTicks((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  // The stylesheet does the geometry; this mirror is for the scroll lock.
  useEffect(() => {
    const mq = window.matchMedia(DETACH_AT);
    const sync = () => setDetached(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Capability is only known in the browser (and only Chromium has it), so it is
  // resolved after mount rather than during render.
  useEffect(() => {
    const api = (window as unknown as { documentPictureInPicture?: PiPWindowApi })
      .documentPictureInPicture;
    setCanDetach(typeof api?.requestWindow === 'function');
  }, []);

  const minimize = useCallback(() => onOpenChange(false), [onOpenChange]);

  const bringBack = useCallback(() => {
    // Closing the popup fires its own `pagehide`, which clears the state; this
    // is the explicit path (and a no-op if the player already closed it).
    setPipWindow((w) => {
      w?.close();
      return null;
    });
  }, []);

  const detach = useCallback(async () => {
    const api = (window as unknown as { documentPictureInPicture?: PiPWindowApi })
      .documentPictureInPicture;
    if (!api?.requestWindow) return;
    try {
      const win = await api.requestWindow({ width: 470, height: 900 });
      // The popup starts empty, so the page's CSS has to travel with it: Next
      // ships stylesheets as <link> in production and <style> in dev — clone
      // whatever is actually there, then the two resets the cabinet relies on.
      win.document.head
        .querySelectorAll('style[data-rf-pip]')
        .forEach((n) => n.remove());
      document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
        const clone = node.cloneNode(true) as HTMLElement;
        clone.setAttribute('data-rf-pip', '1');
        win.document.head.appendChild(clone);
      });
      const reset = win.document.createElement('style');
      reset.setAttribute('data-rf-pip', '1');
      reset.textContent =
        'html,body{margin:0;padding:0;height:100%;overflow:hidden;background:#0D0A14;color:#F8F9FA;}';
      win.document.head.appendChild(reset);
      win.document.title = 'casino.fun — cabinet';
      win.addEventListener('pagehide', () => {
        setPipWindow((cur) => (cur === win ? null : cur));
      });
      setPipWindow(win);
    } catch {
      // Denied, or the browser refused the popup: the drawer stays right here.
    }
  }, []);

  // Minimizing (X, Escape, TERMINATE, or the nav PLAY toggling off) parks the
  // drawer, and a parked drawer has no business holding a window open.
  useEffect(() => {
    if (!open && pipWindow) {
      pipWindow.close();
      setPipWindow(null);
    }
  }, [open, pipWindow]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // Escape parks the drawer — it does not throw the tickets away.
      if (e.key === 'Escape') minimize();
    };
    window.addEventListener('keydown', onKey);
    // A full-screen drawer covers the page, so freeze the page under it.
    // iOS Safari ignores `overflow: hidden` on <body> on its own, so we also
    // pin the body with `position: fixed` at the current scroll offset; without
    // this the page keeps scrolling behind the drawer (feels "stuck").
    // A floating window does not cover the page, so it must not lock it.
    const lock = detached && !pipWindow;
    let restoreScroll = 0;
    const prevOverflow = document.body.style.overflow;
    const prevPosition = document.body.style.position;
    const prevTop = document.body.style.top;
    const prevWidth = document.body.style.width;
    if (lock) {
      restoreScroll = window.scrollY;
      document.body.style.overflow = 'hidden';
      document.body.style.position = 'fixed';
      document.body.style.top = `-${restoreScroll}px`;
      document.body.style.width = '100%';
    }
    return () => {
      if (lock) {
        document.body.style.overflow = prevOverflow;
        document.body.style.position = prevPosition;
        document.body.style.top = prevTop;
        document.body.style.width = prevWidth;
        window.scrollTo(0, restoreScroll);
      }
      window.removeEventListener('keydown', onKey);
    };
  }, [open, detached, pipWindow, minimize]);

  const left = CYCLE - (ticks % CYCLE);
  const fill = ((ticks % CYCLE) / CYCLE) * 100;
  const burning = left <= 10;
  const claimable = status?.claimable ?? 0;
  const tickets = status?.tickets ?? 0;

  // What the parked drawer has to say for itself, in the order that matters:
  // money waiting first, then tickets in play, then the draw clock.
  const summary =
    claimable > 0
      ? `${claimable} to collect · ${tickets} ticket${tickets === 1 ? '' : 's'}`
      : tickets > 0
        ? `${tickets} ticket${tickets === 1 ? '' : 's'} · ${left}s to the draw`
        : `${left}s to the draw`;

  // One cabinet face, moved between the drawer and the floating window. It is a
  // single element, never a copy, so the machine keeps its state when it moves.
  const face = (
    <div
      className={`rf-tray-face rf-tray-back ${open ? '' : 'is-parked'}`}
      role={open ? 'dialog' : undefined}
      aria-hidden={open ? undefined : true}
      aria-label="Play Casino — the cabinet"
    >
      <div className="rf-tray-head rf-tray-head-back">
        <span className="rf-tray-tag">
          <i aria-hidden="true" />
          PLAY CASINO
        </span>
        <span className="rf-tray-cab-label">
          {pipWindow ? 'FLOATING' : tickets > 0 ? `${tickets} TICKET${tickets === 1 ? '' : 'S'}` : 'THE CABINET'}
        </span>
        {canDetach && (
          <button
            type="button"
            className={`rf-tray-x rf-tray-detach ${pipWindow ? 'is-on' : ''}`}
            onClick={() => (pipWindow ? bringBack() : void detach())}
            aria-label={pipWindow ? 'Dock the cabinet back into the page' : 'Detach the cabinet into a floating window'}
            title={
              pipWindow
                ? 'Bring the cabinet back into the page'
                : 'Detach — the cabinet floats above any screen, even while this page is in the background'
            }
          >
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2.2" y="3.6" width="8" height="7.4" rx="1.4" />
              <path d="M8.4 8.2h4M10.6 6l2 2.2-2 2.2" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className="rf-tray-x"
          onClick={minimize}
          aria-label="Minimize the cabinet"
          title="Minimize — the tickets keep running"
        >
          <svg
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M3.5 10.5 8 6l4.5 4.5" />
          </svg>
        </button>
      </div>

      <div className="rf-tray-cab-body">{renderCabinet(minimize)}</div>
    </div>
  );

  return (
    <>
      <div
        className={`rf-tray ${open && !pipWindow ? 'is-open' : ''} ${detached ? 'is-detached' : ''}`}
      >
        {!open && (
          <button
            type="button"
            className={`rf-play ${burning ? 'is-draw' : ''} ${claimable > 0 ? 'is-win' : ''}`}
            onClick={() => onOpenChange(true)}
            title={`Play Casino — ${summary}`}
            aria-label={`Play Casino: open the slot cabinet (${summary})`}
          >
            <span className={`rf-play-ic ${burning ? 'is-burning' : ''}`} aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="17"
                height="17"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="4.5" width="18" height="15" rx="3.2" />
                <path d="M7.4 9.2h1.5M11.2 9.2h1.6M15.1 9.2h1.5" />
                <path d="M8.2 15h7.6" />
              </svg>
              {burning && (
                <span
                  className="rf-play-ring"
                  style={{ ['--rf-ring' as string]: `${(left / 10) * 360}deg` }}
                />
              )}
            </span>
            <span className="rf-play-txt">
              <strong>PLAY CASINO</strong>
              <em>{summary}</em>
            </span>
            <span className="rf-play-pct">{Math.round(fill)}%</span>
            <span className="rf-play-fill" aria-hidden="true" style={{ width: `${fill.toFixed(1)}%` }} />
          </button>
        )}

        {/* In the page, unless the cabinet has left for the floating window. */}
        {mounted && !pipWindow && face}

        {/* Detached: a one-line chip that brings it home. */}
        {pipWindow && (
          <button type="button" className="rf-pip-chip" onClick={bringBack}>
            <span aria-hidden="true">⧉</span>
            Cabinet is floating — bring it back
          </button>
        )}
      </div>

      {pipWindow &&
        open &&
        mounted &&
        createPortal(
          <div className="rf-app rf-pip-shell" data-pip="1">
            {face}
          </div>,
          pipWindow.document.body,
        )}
    </>
  );
}
