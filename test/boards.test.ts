import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData } from 'viem'
import {
  completedAt,
  computeCompletions,
  decodeMintBoards,
  MINT_ABI,
  type DeviceBoard,
} from '../lib/boards'

/**
 * The keeper's win declaration is only as good as this arithmetic. The mirror
 * must agree with `GridLib.completedAt`, or an honest win is declared at the
 * wrong draw (or never) — which is the whole point of BLK-2.
 */

// Three rows of five, all cold at mint.
const BOARD = [
  1, 2, 3, 4, 5, 0, 0, 0, 0,
  6, 7, 8, 9, 10, 0, 0, 0, 0,
  11, 12, 13, 14, 15, 0, 0, 0, 0,
]

describe('boards — completedAt mirrors GridLib', () => {
  it('early five is the fifth-earliest hit, not the fifth hit drawn', () => {
    // 1..5 land at draws 1,3,5,7,9.
    const drawn = [1, 20, 2, 30, 3, 40, 4, 50, 5]
    assert.equal(completedAt(BOARD, drawn, 0), 9)
    // The top row completes on the same draw.
    assert.equal(completedAt(BOARD, drawn, 1), 9)
  })

  it('returns 0 until a tier actually completes', () => {
    assert.equal(completedAt(BOARD, [1, 20, 2, 30], 0), 0)
    assert.equal(completedAt(BOARD, [1, 2, 3, 4, 5, 6, 7, 8, 9], 2), 0)
  })

  it('a line completes on its own row, not another', () => {
    // Row 2 (6..10) lands before row 0.
    const drawn = [6, 7, 8, 9, 10, 1, 2, 3, 4, 5]
    assert.equal(completedAt(BOARD, drawn, 2), 5)
    assert.equal(completedAt(BOARD, drawn, 1), 10)
  })

  it('a full house completes on the last of the fifteen', () => {
    const drawn = [11, 12, 13, 14, 15, 6, 7, 8, 9, 10, 1, 2, 3, 4, 5]
    assert.equal(completedAt(BOARD, drawn, 4), 15)
  })
})

describe('boards — computeCompletions', () => {
  const devices: DeviceBoard[] = [{ deviceId: 0, board: BOARD }]

  it('declares the tiers that finished on the closing draw', () => {
    const drawn = [1, 20, 2, 30, 3, 40, 4, 50, 5] // draw 9
    const completions = computeCompletions(devices, drawn, 9)
    assert.deepEqual(
      completions.sort((a, b) => a.winType - b.winType),
      [
        { deviceId: 0, winType: 0 },
        { deviceId: 0, winType: 1 },
      ],
    )
  })

  it('declares nothing on a later draw', () => {
    const drawn = [1, 20, 2, 30, 3, 40, 4, 50, 5, 60]
    assert.deepEqual(computeCompletions(devices, drawn, 10), [])
  })

  it('puts a full house after the lines for the same device', () => {
    // Top row lands at draws 11-15, so it completes on the same draw (15) as the
    // full house; the line must be listed first or `_allocate` closes the grid.
    const all = [11, 12, 13, 14, 15, 6, 7, 8, 9, 10, 1, 2, 3, 4, 5]
    const completions = computeCompletions(devices, all, 15)
    assert.deepEqual(completions, [
      { deviceId: 0, winType: 1 },
      { deviceId: 0, winType: 4 },
    ])
  })

  it('never declares on draw 0', () => {
    assert.deepEqual(computeCompletions(devices, [], 0), [])
  })
})

describe('boards — decodeMintBoards', () => {
  it('reads the boards back out of a mint transaction', () => {
    const input = encodeFunctionData({
      abi: MINT_ABI,
      functionName: 'mintWithXToken',
      args: [1, [BOARD as never]],
    })
    const boards = decodeMintBoards(input)
    assert.deepEqual(boards, [BOARD])
  })

  it('returns null for a transaction that is not a mint', () => {
    assert.equal(decodeMintBoards('0xdeadbeef'), null)
  })
})
