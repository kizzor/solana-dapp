/**
 * Server-side boards — the piece that lets the keeper PAY winners.
 *
 * The contract keeps only `keccak(board)`; the fifteen numbers live in the mint
 * calldata and nowhere else. `drawNumber` therefore cannot discover which
 * tickets just completed a tier — the authority must hand it a list — so the
 * keeper needs the boards off-chain. This module rebuilds them from the chain
 * itself (mint transactions are public), which means no app-side database and
 * no trust in a browser store.
 *
 * Two halves:
 *   1. `decodeMintBoards` / `collectSessionDevices` — chain → device → board.
 *   2. `completedAt` / `computeCompletions` — mirror of `GridLib.completedAt`,
 *      used to decide which tiers finished on the draw that just closed.
 *
 * Timing rule (matches `RansomeGame.claimWin`): a tier is declared on the draw
 * AFTER it completes. A ball is chosen inside `drawNumber` from `prevrandao`,
 * so the authority cannot know the number it is about to draw; but it can read
 * the number that already landed (`drawnNumbers`), compute the tiers that
 * finished at that draw, and pass them into the next `drawNumber`. The contract
 * allows exactly that window (`drawnUpTo - completedAt <= 1`).
 */

import { decodeFunctionData, parseAbi } from 'viem';
import { getContractEventsChunked } from './rpc-logs';

/** One ticket's 27 cells, row-major, 0 = empty. */
export type DeviceBoard = { deviceId: number; board: number[] };

/** What `drawNumber` wants: a tier a device completed. 4 = full house. */
export type Completion = { deviceId: number; winType: number };

/**
 * Every mint entry point that carries boards. Add a rail here when one is added
 * to the contract, or its mints silently fall out of the index.
 */
export const MINT_ABI = parseAbi([
  'function mintWithXToken(uint8 count, uint8[27][] boards)',
  'function mintWithStablecoin(address stablecoin, uint8 count, uint8[27][] boards, uint256 minXOut)',
]);

export const CONSOLES_MINTED_ABI = parseAbi([
  'event ConsolesMinted(uint256 indexed sessionId, address indexed player, address paymentToken, uint8 count, uint256 xTokensBought)',
]);

/* ── chain → boards ─────────────────────────────────────────────────────── */

/** Decode the boards out of one mint transaction's input. Null if not a mint. */
export function decodeMintBoards(input: `0x${string}`): DeviceBoard['board'][] | null {
  let decoded: { functionName: string; args: unknown };
  try {
    decoded = decodeFunctionData({ abi: MINT_ABI, data: input }) as unknown as {
      functionName: string;
      args: unknown;
    };
  } catch {
    return null;
  }

  // `boards` is the uint8[27][] argument; its position shifts by rail.
  const args = decoded.args as unknown[];
  const boards =
    decoded.functionName === 'mintWithStablecoin' ? args?.[2] : args?.[1];
  if (!Array.isArray(boards)) return null;

  const out: number[][] = [];
  for (const b of boards as unknown[]) {
    if (!Array.isArray(b)) return null;
    out.push(Array.from(b as number[]));
  }
  return out;
}

/**
 * Rebuild `sessionId`'s device → board map from chain history.
 *
 * Devices are numbered sequentially from 0 as mints land (`sessionDeviceCount`),
 * and `ConsolesMinted` preserves that order, so the Nth decoded board is device
 * N. `expected` is the on-chain count: if the scan cannot reach it, the caller
 * must NOT draw — a board missing here is a win that would be lost forever.
 */
export async function collectSessionDevices(
  client: any,
  game: `0x${string}`,
  sessionId: bigint,
  expected: number,
  fromBlock?: bigint,
): Promise<DeviceBoard[]> {
  const from = fromBlock ?? (await defaultFromBlock(client));

  // Chunked: a single wide range is refused by the public RPC (HI-8), and a
  // refused scan here means the keeper refuses to draw — a win lost forever.
  const logs = (await getContractEventsChunked(client, {
    address: game,
    abi: CONSOLES_MINTED_ABI,
    eventName: 'ConsolesMinted',
    args: { sessionId },
    fromBlock: from,
    toBlock: 'latest',
  })) as Array<{
    blockNumber: bigint;
    logIndex: number;
    transactionHash: `0x${string}`;
  }>;

  logs.sort((a, b) => {
    if (a.blockNumber === b.blockNumber) return a.logIndex - b.logIndex;
    return a.blockNumber < b.blockNumber ? -1 : 1;
  });

  const devices: DeviceBoard[] = [];
  for (const log of logs) {
    if (devices.length >= expected) break;
    const tx = (await client.getTransaction({ hash: log.transactionHash })) as {
      input: `0x${string}`;
    };
    const boards = decodeMintBoards(tx.input);
    if (!boards) continue;
    for (const board of boards) {
      devices.push({ deviceId: devices.length, board });
    }
  }
  return devices;
}

/**
 * A live chain may hold millions of blocks; a raffle round is minutes long. When
 * the operator has not pinned `RANSOME_BOARD_SCAN_FROM_BLOCK`, look back far
 * enough to cover a round rather than from genesis.
 */
async function defaultFromBlock(client: any): Promise<bigint> {
  const env = process.env.RANSOME_BOARD_SCAN_FROM_BLOCK;
  if (env) {
    try {
      return BigInt(env);
    } catch {
      /* fall through */
    }
  }
  try {
    const chainId = await client.getChainId();
    if (chainId === 31337) return 0n;
    const latest = (await client.getBlockNumber()) as bigint;
    const lookback = 200_000n;
    return latest > lookback ? latest - lookback : 0n;
  } catch {
    return 0n;
  }
}

/* ── boards → completions (mirror of GridLib.completedAt) ──────────────── */

/**
 * The 1-based draw at which `winType` first became true for `board`, or 0 if it
 * has not. `drawn` is the numbers drawn so far, in draw order.
 *
 * Kept byte-for-byte compatible with `GridLib.completedAt`: 0 = any five,
 * 1–3 = the three rows, 4 = all fifteen. A disagreement here means an honest
 * win is declared at the wrong draw (or not at all).
 */
export function completedAt(
  board: readonly number[],
  drawn: readonly number[],
  winType: number,
): number {
  const firstDrawnAt = (n: number): number => {
    const i = drawn.indexOf(n);
    return i < 0 ? 0 : i + 1;
  };

  if (winType === 0) {
    // The fifth-earliest hit — the five smallest hit draws.
    const best: number[] = [];
    for (let i = 0; i < board.length; i++) {
      const n = board[i];
      if (!n) continue;
      const at = firstDrawnAt(n);
      if (!at) continue;
      let j = 0;
      while (j < best.length && best[j] <= at) j++;
      best.splice(j, 0, at);
      if (best.length > 5) best.length = 5;
    }
    return best.length === 5 ? best[4] : 0;
  }

  let from = 0;
  let to = board.length;
  if (winType <= 3) {
    from = (winType - 1) * 9;
    to = from + 9;
  }

  let latest = 0;
  for (let i = from; i < to; i++) {
    const n = board[i];
    if (!n) continue;
    const at = firstDrawnAt(n);
    if (!at) return 0;
    if (at > latest) latest = at;
  }
  return latest;
}

/**
 * The tiers that finished exactly on `completedDraw`, ready for the next
 * `drawNumber`. A device's full house is appended AFTER its lines: `_allocate`
 * closes the grid when it sees winType 4, and a later line for the same device
 * would revert on `gridClosed`.
 */
export function computeCompletions(
  devices: readonly DeviceBoard[],
  drawn: readonly number[],
  completedDraw: number,
): Completion[] {
  if (completedDraw <= 0) return [];
  const out: Completion[] = [];
  for (const { deviceId, board } of devices) {
    for (const winType of [0, 1, 2, 3]) {
      if (completedAt(board, drawn, winType) === completedDraw) {
        out.push({ deviceId, winType });
      }
    }
    if (completedAt(board, drawn, 4) === completedDraw) {
      out.push({ deviceId, winType: 4 });
    }
  }
  return out;
}
