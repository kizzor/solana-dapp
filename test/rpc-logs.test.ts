import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getContractEventsChunked } from '../lib/rpc-logs'

/**
 * HI-8: the public RPC refuses wide `eth_getLogs` ranges, so the scan is split.
 * The property that matters is arithmetic, not plumbing — every block is read
 * exactly once, and the last chunk ends on the head.
 */
function fakeClient(head: bigint) {
  const ranges: Array<{ from: bigint; to: bigint }> = []
  let headCalls = 0
  const client = {
    getBlockNumber: async () => {
      headCalls++
      return head
    },
    getContractEvents: async (args: { fromBlock: bigint; toBlock: bigint }) => {
      ranges.push({ from: args.fromBlock, to: args.toBlock })
      return [{ blockNumber: args.fromBlock }]
    },
  }
  return { client, ranges, headCalls: () => headCalls }
}

const base = { address: '0x0000000000000000000000000000000000000001', abi: [], eventName: 'X' }

describe('getContractEventsChunked (HI-8)', () => {
  it('tiles the range with no gap and no overlap', async () => {
    const { client, ranges } = fakeClient(1000n)
    const logs = await getContractEventsChunked(client, { ...base, fromBlock: 0n }, 250n)

    assert.deepEqual(ranges, [
      { from: 0n, to: 250n },
      { from: 251n, to: 501n },
      { from: 502n, to: 752n },
      { from: 753n, to: 1000n },
    ])
    // one log per chunk, so nothing was dropped or double-counted
    assert.equal(logs.length, 4)
  })

  it('stops the last chunk on the head, not past it', async () => {
    const { client, ranges } = fakeClient(1000n)
    await getContractEventsChunked(client, { ...base, fromBlock: 900n }, 250n)
    assert.deepEqual(ranges, [{ from: 900n, to: 1000n }])
  })

  it('does not scan when the head is behind the requested start', async () => {
    const { client, ranges } = fakeClient(10n)
    const logs = await getContractEventsChunked(client, { ...base, fromBlock: 100n }, 250n)
    assert.deepEqual(ranges, [])
    assert.deepEqual(logs, [])
  })

  it('honours an explicit toBlock instead of asking for the head', async () => {
    const { client, headCalls } = fakeClient(9999n)
    await getContractEventsChunked(client, { ...base, fromBlock: 0n, toBlock: 100n }, 60n)
    assert.equal(headCalls(), 0)
  })
})
