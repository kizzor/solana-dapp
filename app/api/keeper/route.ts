import { NextResponse } from 'next/server';
import { checkCronAuth, runKeeper } from '@/lib/keeper';

export const dynamic = 'force-dynamic';
/** Three jobs (draw, price, flush) plus WETH/USDG pool reads; two minutes of headroom. */
export const maxDuration = 120;

/**
 * The keeper tick, scheduled from vercel.json once a minute.
 *
 *   GET  — Vercel cron (it sends `Authorization: Bearer $CRON_SECRET`).
 *   POST — the same job by hand, with the same bearer.
 *
 * Unlike /api/draw this route refuses to run at all without CRON_SECRET: it
 * signs with AUTHORITY_PRIVATE_KEY, so "no secret configured" must never mean
 * "open to the internet".
 */
export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}

async function handle(request: Request) {
  const auth = checkCronAuth(request.headers.get('authorization'));
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });
  }

  try {
    const result = await runKeeper();
    // A failed step is reported, not swallowed: the cron log is the only place
    // anyone sees a stuck draw, so a partial tick is a 502 with its reasons.
    return NextResponse.json(result, { status: result.ok ? 200 : 502 });
  } catch (error: any) {
    console.error('Keeper API error:', error);
    return NextResponse.json(
      { ok: false, error: error?.message || 'Keeper tick failed' },
      { status: 500 },
    );
  }
}
