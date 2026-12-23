/**
 * The public Robinhood RPC refuses wide `eth_getLogs` ranges, so any scan that
 * walks history has to be split (HI-8). Both the board index and the launchpad
 * tape need decoded `args`, hence `getContractEvents` per chunk rather than a
 * single raw `getLogs`.
 *
 * Ranges are inclusive and consecutive: `from … from+chunk`, then
 * `from+chunk+1 …`, so no block is read twice and none is skipped.
 */

const DEFAULT_CHUNK_BLOCKS = 100_000n;

export function logChunkBlocks(): bigint {
  const n = Number(process.env.RPC_LOG_CHUNK_BLOCKS);
  return Number.isFinite(n) && n > 0 ? BigInt(Math.floor(n)) : DEFAULT_CHUNK_BLOCKS;
}

type EventArgs = {
  address: any;
  abi: any;
  eventName: string;
  args?: any;
  fromBlock: bigint;
  toBlock?: bigint | 'latest';
};

export async function getContractEventsChunked(
  client: any,
  args: EventArgs,
  chunkBlocks: bigint = logChunkBlocks(),
): Promise<any[]> {
  const head =
    args.toBlock && args.toBlock !== 'latest'
      ? args.toBlock
      : await client.getBlockNumber({ cacheTime: 0 });

  if (head < args.fromBlock) return [];

  const logs: any[] = [];
  for (let from = args.fromBlock; from <= head; from += chunkBlocks + 1n) {
    const to = from + chunkBlocks > head ? head : from + chunkBlocks;
    const chunk = await client.getContractEvents({ ...args, fromBlock: from, toBlock: to });
    logs.push(...chunk);
  }
  return logs;
}
