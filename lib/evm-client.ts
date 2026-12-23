import { createPublicClient } from 'viem';
import { ROBINHOOD_CHAIN } from './robinhood-config';
import { robinhoodTransport } from './rpc-transport';

// Read from the chain config so the browser bundle follows the same RPC as the
// rest of the app. A non-public env var is not inlined into the client, which
// previously left local mode reading the production RPC.
//
// The transport carries every configured endpoint with an ordered fallback
// (HI-8): one dead provider is a retry, not a blank board.
export const evmPublicClient = createPublicClient({
  chain: ROBINHOOD_CHAIN as any,
  transport: robinhoodTransport(),
});
