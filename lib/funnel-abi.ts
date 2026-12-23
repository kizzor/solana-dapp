/**
 * FunnelMarket — the coin vote and round settlement on chain.
 *
 * Every ticket minted in the current round is one vote; one coin per vote;
 * each vote liquidates $0.25 (half of the $0.50 ticket) of that coin at the
 * round's final draw, before the next game starts.
 */
export const FUNNEL_MARKET_ABI = [
  {
    type: 'function',
    name: 'vote',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'count', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'votes',
    stateMutability: 'view',
    inputs: [
      { name: 'sessionId', type: 'uint256' },
      { name: 'token', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'usedVotes',
    stateMutability: 'view',
    inputs: [
      { name: 'sessionId', type: 'uint256' },
      { name: 'wallet', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'coinReserve',
    stateMutability: 'view',
    inputs: [{ name: 'token', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'coinsToSell',
    stateMutability: 'view',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'voteCount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'quoteLiquidation',
    stateMutability: 'view',
    inputs: [
      { name: 'sessionId', type: 'uint256' },
      { name: 'token', type: 'address' },
    ],
    outputs: [
      { name: 'voteCount', type: 'uint256' },
      { name: 'coinAmount', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'roundSettled',
    stateMutability: 'view',
    inputs: [{ name: 'sessionId', type: 'uint256' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'votedCoins',
    stateMutability: 'view',
    inputs: [{ name: 'sessionId', type: 'uint256' }],
    outputs: [{ name: '', type: 'address[]' }],
  },
  {
    type: 'function',
    name: 'VOTE_USD',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'ethPriceInUsd',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'authority',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'setEthPriceInUsd',
    stateMutability: 'nonpayable',
    inputs: [{ name: '_price8dp', type: 'uint256' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'setAuthority',
    stateMutability: 'nonpayable',
    inputs: [{ name: '_authority', type: 'address' }],
    outputs: [],
  },
] as const;
