import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { parseEther } from 'viem'
import {
  DRAW_SECONDS,
  checkCronAuth,
  drawIsDue,
  humanPrice,
  minRaffleOutFor,
  nextDrawAt,
  priceInBand,
  priceUsd8dp,
  shouldWritePrice,
  sqrtPriceToPrice,
} from '../lib/keeper'

/**
 * The keeper's decisions are pure on purpose — a cron that runs every minute has
 * to be testable without a chain. These cases are the arithmetic behind the
 * three jobs; the transactions themselves need the local node (§6.21.4).
 */

describe('keeper — the draw clock', () => {
  it('schedules one ball a minute from the session start', () => {
    assert.equal(DRAW_SECONDS, 60)
    assert.equal(nextDrawAt(1_000, 0), 1_060)
    assert.equal(nextDrawAt(1_000, 4), 1_300)
  })

  it('is only due after the interval has elapsed', () => {
    assert.equal(drawIsDue(1_000, 0, 1_059), false)
    assert.equal(drawIsDue(1_000, 0, 1_060), true)
    assert.equal(drawIsDue(1_000, 0, 9_999), true)
  })

  it('stops at the 59th draw', () => {
    assert.equal(drawIsDue(1_000, 58, 1_000 + 59 * 60), true)
    assert.equal(drawIsDue(1_000, 59, 1_000_000), false)
  })
})

describe('keeper — pool price math', () => {
  it('turns a sqrtPriceX96 of 2^96 into a 1:1 price', () => {
    assert.equal(sqrtPriceToPrice(2n ** 96n), 1)
    assert.equal(sqrtPriceToPrice(0n), 0)
  })

  it('handles either token order', () => {
    // token0 quoted in token1, both 18 dp
    assert.equal(humanPrice(2, true, 18, 18), 2)
    // same pool, base is token1 → invert
    assert.equal(humanPrice(2, false, 18, 18), 0.5)
  })

  it('rescales raw ratios by decimals', () => {
    // 6 dp base (USDG) quoted in 18 dp WETH at a raw ratio of 1
    assert.equal(humanPrice(1, true, 6, 18), 1e-12)
    assert.equal(humanPrice(0, true, 6, 18), 0)
  })

  it('quotes a token in USD from the two pool legs', () => {
    // 1 token = 0.0002 WETH, 1 WETH = 2,500 USDG → $0.50
    assert.equal(priceUsd8dp(1 / 5_000, 2_500), 50_000_000n)
    assert.equal(priceUsd8dp(0, 2_500), null)
    assert.equal(priceUsd8dp(-1, 2_500), null)
  })

  it('rejects a price outside the sanity band', () => {
    assert.equal(priceInBand(50_000_000n), true)
    assert.equal(priceInBand(0n), false)
    assert.equal(priceInBand(1_000_000_000_000n), false)
  })
})

describe('keeper — when to write the price', () => {
  it('always writes an unset price', () => {
    assert.equal(shouldWritePrice(0n, 50_000_000n), true)
  })

  it('ignores movement inside the 1 % dead band', () => {
    assert.equal(shouldWritePrice(100_000_000n, 100_500_000n), false)
    assert.equal(shouldWritePrice(100_000_000n, 99_500_000n), false)
  })

  it('writes once the band is crossed in either direction', () => {
    assert.equal(shouldWritePrice(100_000_000n, 101_000_000n), true)
    assert.equal(shouldWritePrice(100_000_000n, 99_000_000n), true)
  })

  it('never writes a zero price', () => {
    assert.equal(shouldWritePrice(100_000_000n, 0n), false)
  })
})

describe('keeper — the flush guard', () => {
  it('prices minRaffleOut from the pool and shaves the slippage band', () => {
    // 1 WETH × 5,000 tokens/WETH = 5,000 - 3 % = 4,850, minus the 1 wei shave
    assert.equal(minRaffleOutFor(parseEther('1'), 5_000, 18, 300), parseEther('4850') - 1n)
  })

  it('clamps absurd slippage to 20 %', () => {
    assert.equal(minRaffleOutFor(parseEther('1'), 5_000, 18, 5_000), parseEther('4000') - 1n)
  })

  it('refuses to guess a guard with no inputs', () => {
    assert.equal(minRaffleOutFor(0n, 5_000, 18, 300), 0n)
    assert.equal(minRaffleOutFor(parseEther('1'), 0, 18, 300), 0n)
  })
})

describe('keeper — fail-closed auth (HI-4)', () => {
  const original = process.env.CRON_SECRET
  after(() => {
    if (original === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = original
  })

  it('refuses to run at all without CRON_SECRET', () => {
    delete process.env.CRON_SECRET
    const result = checkCronAuth('Bearer anything')
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 503)
  })

  it('rejects a missing or wrong bearer', () => {
    process.env.CRON_SECRET = 'test-secret'
    for (const header of [null, '', 'Bearer wrong', 'test-secret']) {
      const result = checkCronAuth(header)
      assert.equal(result.ok, false, `header ${header} must not pass`)
      if (!result.ok) assert.equal(result.status, 401)
    }
  })

  it('accepts the exact bearer', () => {
    process.env.CRON_SECRET = 'test-secret'
    assert.equal(checkCronAuth('Bearer test-secret').ok, true)
  })
})
