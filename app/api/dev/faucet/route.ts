/**
 * Local-test faucet for chain 31337.
 *
 * A browser wallet that is new to the local node holds neither ETH nor the ticket
 * token, so it cannot mint a raffle. TestXToken's supply sits with the deployer
 * (Hardhat account #0); this route impersonates that holder ON THE LOCAL NODE
 * ONLY, tops the caller up with gas ETH and a ticket-sized token balance, and
 * mints through TestXToken.faucet() when that is the token in play.
 *
 * It refuses to exist anywhere else: wrong chain id, or an RPC that is not
 * loopback, is a 404. There is no key here — the node signs for the impersonated
 * account — and nothing is exposed on 4663.
 */

import { NextResponse } from 'next/server'
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  http,
  isAddress,
  parseEther,
} from 'viem'
import { hardhat } from 'viem/chains'

const RPC = process.env.NEXT_PUBLIC_ROBINHOOD_RPC_URL || 'http://127.0.0.1:8545'
const TOKEN = process.env.NEXT_PUBLIC_X_TOKEN_ADDRESS as `0x${string}` | undefined

/** The deployer holds TestXToken's supply on the plain local harness. */
const FUNDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as `0x${string}`

const ETH_GIFT = parseEther(process.env.LOCAL_FAUCET_ETH ?? '5')
const TOKEN_GIFT = parseEther(process.env.LOCAL_FAUCET_TOKENS ?? '25000')

/** True only on a local harness: 31337, loopback RPC, and the dev flag set. */
const ENABLED =
  process.env.NEXT_PUBLIC_LOCAL_FAUCET === 'true' &&
  process.env.NEXT_PUBLIC_CHAIN_ID === '31337' &&
  /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:|\/|$)/.test(RPC)

export async function POST(req: Request) {
  if (!ENABLED) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!TOKEN) return NextResponse.json({ error: 'No test token configured' }, { status: 500 })

  const body = (await req.json().catch(() => ({}))) as { address?: string }
  if (!body.address || !isAddress(body.address)) {
    return NextResponse.json({ error: 'A valid address is required' }, { status: 400 })
  }
  const to = body.address as `0x${string}`

  try {
    const transport = http(RPC)
    const publicClient = createPublicClient({ chain: hardhat, transport })
    const testClient = createTestClient({ chain: hardhat, mode: 'hardhat', transport })

    await testClient.impersonateAccount({ address: FUNDER })
    await testClient.setBalance({ address: FUNDER, value: parseEther('100') })

    // Top the gas up rather than overwrite it: a player who already funded the
    // wallet from a Hardhat account must not be reset to 5 ETH by a faucet press.
    const current = await publicClient.getBalance({ address: to })
    if (current < ETH_GIFT) await testClient.setBalance({ address: to, value: ETH_GIFT })

    const funder = createWalletClient({ account: FUNDER, chain: hardhat, transport })
    const hash = await (funder as any).writeContract({
      address: TOKEN,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [to, TOKEN_GIFT],
    })
    const receipt = await publicClient.waitForTransactionReceipt({ hash })

    const balance = (await (publicClient as any).readContract({
      address: TOKEN,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [to],
    })) as bigint

    return NextResponse.json({
      ok: true,
      hash,
      blockNumber: receipt.blockNumber.toString(),
      eth: ETH_GIFT.toString(),
      tokens: balance.toString(),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.shortMessage || e?.message || 'faucet failed' }, { status: 502 })
  }
}
