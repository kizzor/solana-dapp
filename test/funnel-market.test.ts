import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { network } from 'hardhat'
import { parseEther } from 'viem'
import { deployLocalStack } from '../scripts/local-stack'

const { viem } = await network.connect()

type Board = number[]
const board = (rows: number[][]): Board => rows.flat()

const FIRST_BOARD = board([
  [1, 11, 21, 31, 41, 0, 0, 0, 0],
  [2, 12, 22, 32, 42, 0, 0, 0, 0],
  [3, 13, 23, 33, 43, 0, 0, 0, 0],
])
const SECOND_BOARD = board([
  [4, 14, 24, 34, 44, 0, 0, 0, 0],
  [5, 15, 25, 35, 45, 0, 0, 0, 0],
  [6, 16, 26, 36, 46, 0, 0, 0, 0],
])

async function launchCoin(stack: any, creator: any, name: string, symbol: string) {
  const fee = await stack.launchFactory.read.LAUNCH_FEE()
  await stack.launchFactory.write.createCoin(
    [name, symbol, 'Funnel vote test coin.', creator.account.address, 0n],
    { account: creator.account, value: fee + parseEther('1') },
  )
  const count = Number(await stack.launchFactory.read.coinCount())
  const coin = (await stack.launchFactory.read.coins([BigInt(count - 1)])) as any
  const curve = await viem.getContractAt('LaunchCurve', coin.curve)
  // Only graduated coins can be voted; push this coin over the ceiling and graduate it.
  await (await viem.getTestClient()).mine({ blocks: 3 })
  const q = await curve.read.quoteBuy([parseEther('3.25')])
  await curve.write.buy([q[0]], { account: stack.venue.account, value: parseEther('3.25') })
  await curve.write.graduate()
  return { token: coin.token as `0x${string}`, curve: coin.curve as `0x${string}` }
}

describe('FunnelMarket — coin vote and round start settlement', () => {
  it('gives each ticket-minting wallet one vote per ticket, one coin per vote', async () => {
    const stack = await deployLocalStack(viem)
    const { player } = stack
    const coinA = await launchCoin(stack, stack.deployer, 'Coin A', 'COINA')
    const coinB = await launchCoin(stack, stack.deployer, 'Coin B', 'COINB')

    // Two tickets for the waiting round => two votes; one coin per vote.
    await stack.raffle.write.faucet({ account: player.account })
    await stack.raffle.write.approve([stack.game.address, parseEther('2')], { account: player.account })
    await stack.game.write.mintWithXToken([2, [FIRST_BOARD, SECOND_BOARD]], { account: player.account })

    const session = await stack.game.read.currentSessionId()
    assert.equal(await stack.game.read.roundTickets([session, player.account.address]), 2n)

    await stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account })
    await stack.funnelMarket.write.vote([coinB.token, 1n], { account: player.account })

    assert.equal(await stack.funnelMarket.read.votes([session, coinA.token]), 1n)
    assert.equal(await stack.funnelMarket.read.votes([session, coinB.token]), 1n)
    assert.equal(await stack.funnelMarket.read.usedVotes([session, player.account.address]), 2n)
    const voted = (await stack.funnelMarket.read.votedCoins([session])) as `0x${string}`[]
    assert.deepEqual(voted, [coinA.token, coinB.token])

    // No tickets left for a third vote.
    await assert.rejects(
      stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account }),
      /not enough tickets/,
    )
    // Only LaunchFactory coins can receive a vote.
    await assert.rejects(
      stack.funnelMarket.write.vote([stack.vault.address, 1n], { account: player.account }),
      /not a coin/,
    )
  })

  it('settles the vote at startRound, before draw 1, and injects CASINO straight into the pot', async () => {
    const stack = await deployLocalStack(viem)
    const { player } = stack
    const coinA = await launchCoin(stack, stack.deployer, 'Coin A', 'COINA')
    const coinB = await launchCoin(stack, stack.deployer, 'Coin B', 'COINB')

    const beforeA = await stack.funnelMarket.read.coinReserve([coinA.token])
    const beforeB = await stack.funnelMarket.read.coinReserve([coinB.token])
    assert.ok(beforeA > 0n && beforeB > 0n, 'the launched coins are in the funnel')

    await stack.raffle.write.faucet({ account: player.account })
    await stack.raffle.write.approve([stack.game.address, parseEther('2')], { account: player.account })
    await stack.game.write.mintWithXToken([2, [FIRST_BOARD, SECOND_BOARD]], { account: player.account })

    const session = await stack.game.read.currentSessionId()
    await stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account })
    await stack.funnelMarket.write.vote([coinB.token, 1n], { account: player.account })

    // A vote is worth $0.25 at the current coin price, capped by the funnel balance.
    const [votesA, quoteA] = (await stack.funnelMarket.read.quoteLiquidation([session, coinA.token])) as [
      bigint,
      bigint,
    ]
    assert.equal(votesA, 1n)
    assert.ok(quoteA > 0n && quoteA < beforeA, 'liquidates part of the voted coin')

    // Not settled while the round waits.
    assert.equal(await stack.funnelMarket.read.roundSettled([session]), false, 'round is open')

    // startRound swaps the voted coins into the pot BEFORE draw 1.
    const potBefore = await stack.vault.read.prizePoolReserve()
    const funnelBefore = await stack.vault.read.funnelReserve()
    await stack.game.write.startRound()

    assert.equal(await stack.funnelMarket.read.roundSettled([session]), true, 'settled at round start')
    assert.equal(await stack.vault.read.funnelReserve(), 0n, 'the whole funnel moved into the pot')
    const potAfter = await stack.vault.read.prizePoolReserve()
    const injected = potAfter - potBefore - funnelBefore
    assert.ok(injected > 0n, 'voted coins were swapped and the CASINO went straight into the pot')
    // Both voted coins were touched; the unvoted coins in the funnel were not needed.
    const afterA = await stack.funnelMarket.read.coinReserve([coinA.token])
    const afterB = await stack.funnelMarket.read.coinReserve([coinB.token])
    assert.ok(afterA < beforeA && afterB > 0n && afterB < beforeB)

    // The final pot of the round includes the CASINO from the vote (the 1%
    // round fee is already taken out of potAfter, charged once at startRound).
    const [potAtStart] = (await stack.game.read.roundPot()) as [bigint, bigint, bigint, bigint]
    assert.equal(potAtStart, potAfter, 'the pot is fixed with the voted CASINO before draw 1')

    // Settlement runs once.
    await assert.rejects(stack.funnelMarket.write.settleRound([session]), /settled/)
    // Voting is closed once the round draws.
    await assert.rejects(
      stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account }),
      /round started|not enough tickets/,
    )

    // Draw 59 closes the round; the next round starts with a fresh vote.
    for (let n = 1; n <= 59; n++) await stack.game.write.drawNumber([[]])
    const newSession = await stack.game.read.currentSessionId()
    assert.notEqual(newSession, session)
    await assert.rejects(
      stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account }),
      /not enough tickets/,
    )
  })

  it('holds tickets minted while a round draws for the next round, settled before its first draw', async () => {
    const stack = await deployLocalStack(viem)
    const { player } = stack
    const coinA = await launchCoin(stack, stack.deployer, 'Coin A', 'COINA')
    const coinB = await launchCoin(stack, stack.deployer, 'Coin B', 'COINB')

    // Start round 1 so it is drawing while the player mints.
    await stack.game.write.startRound()
    const session = await stack.game.read.currentSessionId()

    const beforeA = await stack.funnelMarket.read.coinReserve([coinA.token])
    const beforeB = await stack.funnelMarket.read.coinReserve([coinB.token])

    await stack.raffle.write.faucet({ account: player.account })
    await stack.raffle.write.approve([stack.game.address, parseEther('2')], { account: player.account })
    await stack.game.write.mintWithXToken([2, [FIRST_BOARD, SECOND_BOARD]], { account: player.account })

    const next = session + 1n
    assert.equal(await stack.game.read.openSessionId(), next, 'tickets wait for the next round')
    assert.equal(await stack.game.read.roundTickets([next, player.account.address]), 2n)

    await stack.funnelMarket.write.vote([coinA.token, 1n], { account: player.account })
    await stack.funnelMarket.write.vote([coinB.token, 1n], { account: player.account })
    assert.equal(await stack.funnelMarket.read.votes([next, coinA.token]), 1n)
    assert.equal(await stack.funnelMarket.read.votes([next, coinB.token]), 1n)
    assert.equal(await stack.funnelMarket.read.roundSettled([next]), false, 'round 1 is still drawing')
    assert.equal(await stack.funnelMarket.read.coinReserve([coinA.token]), beforeA, 'nothing sold mid-round')

    // Draw 59 closes round 1 and opens round 2's waiting phase.
    for (let n = 1; n <= 59; n++) await stack.game.write.drawNumber([[]])
    assert.equal(await stack.game.read.currentSessionId(), next)
    assert.equal(await stack.game.read.isDrawing([next]), false, 'round 2 waits before draw 1')

    // Round 2 starts: the voted coins are sold before its first draw.
    const potBefore = await stack.vault.read.prizePoolReserve()
    const funnelBefore = await stack.vault.read.funnelReserve()
    await stack.game.write.startRound()

    assert.equal(await stack.game.read.isDrawing([next]), true)
    assert.equal(await stack.funnelMarket.read.roundSettled([next]), true, 'settled at round 2 start')
    const injected =
      (await stack.vault.read.prizePoolReserve()) - potBefore - funnelBefore
    assert.ok(injected > 0n, 'the voted CASINO is in round 2 pot before draw 1')
    assert.ok((await stack.funnelMarket.read.coinReserve([coinA.token])) < beforeA)
    assert.ok((await stack.funnelMarket.read.coinReserve([coinB.token])) < beforeB)
    const potAfter = await stack.vault.read.prizePoolReserve()
    const [potAtStart] = (await stack.game.read.roundPot()) as [bigint, bigint, bigint, bigint]
    assert.equal(potAtStart, potAfter, 'pot is fixed after the 1% round fee')
  })

  it('ends the round at the FH3 draw, long before draw 59, after settling the vote at start', async () => {
    const stack = await deployLocalStack(viem)
    const { player } = stack
    const coinA = await launchCoin(stack, stack.deployer, 'Coin A', 'COINA')

    await stack.raffle.write.faucet({ account: player.account })
    await stack.raffle.write.approve([stack.game.address, parseEther('4')], { account: player.account })
    const boards = [
      board([[7, 17, 27, 37, 47, 0, 0, 0, 0], [8, 18, 28, 38, 48, 0, 0, 0, 0], [9, 19, 29, 39, 49, 0, 0, 0, 0]]),
      board([[10, 20, 30, 40, 50, 0, 0, 0, 0], [11, 21, 31, 41, 51, 0, 0, 0, 0], [12, 22, 32, 42, 52, 0, 0, 0, 0]]),
      board([[13, 23, 33, 43, 53, 0, 0, 0, 0], [14, 24, 34, 44, 54, 0, 0, 0, 0], [15, 25, 35, 45, 55, 0, 0, 0, 0]]),
      board([[16, 26, 36, 46, 56, 0, 0, 0, 0], [57, 58, 59, 60, 61, 0, 0, 0, 0], [62, 63, 64, 65, 66, 0, 0, 0, 0]]),
    ]
    await stack.game.write.mintWithXToken([4, boards], { account: player.account })
    const session = await stack.game.read.currentSessionId()
    await stack.funnelMarket.write.vote([coinA.token, 2n], { account: player.account })

    const potBefore = await stack.vault.read.prizePoolReserve()
    const funnelBefore = await stack.vault.read.funnelReserve()
    await stack.game.write.startRound()
    const injected = (await stack.vault.read.prizePoolReserve()) - potBefore - funnelBefore
    assert.ok(injected > 0n, 'voted coins went into the pot at the round start')

    const fh = (deviceId: number) => [{ deviceId: BigInt(deviceId), winType: 4 }]

    await stack.game.write.drawNumber([fh(0)]) // FH1
    await stack.game.write.drawNumber([fh(1)]) // FH2
    assert.equal(await stack.game.read.currentSessionId(), session, 'still open before FH3')

    await stack.game.write.drawNumber([fh(2)]) // FH3 closes the round on draw 3
    assert.equal(await stack.game.read.currentSessionId(), session + 1n, 'round rolled on FH3, long before draw 59')
    assert.equal(await stack.game.read.isRoundSettled([session]), true)
  })
})
