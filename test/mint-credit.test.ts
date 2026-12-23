import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { network } from 'hardhat'
import { parseEther, zeroAddress } from 'viem'

const { viem } = await network.connect()

/** $0.50 / 50_000_000 = 1 token per ticket. */
const ONE_TOKEN_PER_TICKET = 50_000_000n

/** A legal cold card: fifteen unique numbers, five per row, none on the wall yet. */
const EARLY_BOARD = [
  1, 11, 21, 31, 41, 0, 0, 0, 0,
  2, 12, 22, 32, 42, 0, 0, 0, 0,
  3, 13, 23, 33, 43, 0, 0, 0, 0,
]

/**
 * MD-12: the mint must credit what the vault actually received. With the plain
 * MockERC20 the two numbers are equal and the bug is invisible — this stack swaps
 * in a 1%-on-transfer token, which is the only way to make them differ.
 */
async function deployGameWithFeeToken() {
  const [owner, alice] = await viem.getWalletClients()

  const token = await viem.deployContract('MockFeeERC20', ['Fee Token', 'FEE', 18])
  const usdg = await viem.deployContract('MockERC20', ['USDG', 'USDG', 6])
  const usdc = await viem.deployContract('MockERC20', ['USDC', 'USDC', 6])
  const usdt = await viem.deployContract('MockERC20', ['USDT', 'USDT', 6])
  const lockVault = await viem.deployContract('XLockVault', [token.address, parseEther('1000')])
  const vault = await viem.deployContract('RansomeVault', [token.address, owner.account.address])

  const game = await viem.deployContract('RansomeGame', [
    token.address,
    usdg.address,
    usdt.address,
    usdc.address,
    lockVault.address,
    vault.address,
    zeroAddress, // no router: the token rail is direct
    owner.account.address,
  ])
  await vault.write.setGameContract([game.address])
  await game.write.setTokenPriceInUsd([ONE_TOKEN_PER_TICKET])

  return { owner, alice, token, vault, game }
}

describe('mintWithXToken credits the measured delta (MD-12)', () => {
  it('reserves what arrived, not what the ticket price asked for', async () => {
    const { alice, token, vault, game } = await deployGameWithFeeToken()

    const payment = parseEther('1') // one ticket
    await token.write.mint([alice.account.address, parseEther('4')])
    await token.write.approve([game.address, parseEther('4')], { account: alice.account })

    const before = await vault.read.totalXPrizeAccumulated()
    await game.write.mintWithXToken([1, [EARLY_BOARD]], { account: alice.account })
    const credited = (await vault.read.totalXPrizeAccumulated()) - before

    // 1% is burned in flight, so the vault sees 99% of the payment.
    const arrived = payment - payment / 100n
    assert.equal(credited, arrived, 'vault must credit the 99% that arrived')
    assert.ok(credited < payment, 'gross credit is exactly the bug this closes')

    // The round counter must agree with the vault, because the UI reads the
    // round's mint volume from `roundMintedX`.
    const open = await game.read.openSessionId()
    assert.equal(await game.read.roundMintedX([open]), credited)
  })

  it('still credits the full amount for a plain token', async () => {
    const [owner, alice] = await viem.getWalletClients()
    const raffle = await viem.deployContract('MockERC20', ['RAFFLE', 'RAFFLE', 18])
    const usdg = await viem.deployContract('MockERC20', ['USDG', 'USDG', 6])
    const usdc = await viem.deployContract('MockERC20', ['USDC', 'USDC', 6])
    const usdt = await viem.deployContract('MockERC20', ['USDT', 'USDT', 6])
    const lockVault = await viem.deployContract('XLockVault', [raffle.address, parseEther('1000')])
    const vault = await viem.deployContract('RansomeVault', [raffle.address, owner.account.address])
    const game = await viem.deployContract('RansomeGame', [
      raffle.address,
      usdg.address,
      usdt.address,
      usdc.address,
      lockVault.address,
      vault.address,
      zeroAddress,
      owner.account.address,
    ])
    await vault.write.setGameContract([game.address])
    await game.write.setTokenPriceInUsd([ONE_TOKEN_PER_TICKET])

    const payment = parseEther('1') // one ticket
    await raffle.write.mint([alice.account.address, parseEther('3')])
    await raffle.write.approve([game.address, parseEther('3')], { account: alice.account })

    const before = await vault.read.totalXPrizeAccumulated()
    await game.write.mintWithXToken([1, [EARLY_BOARD]], { account: alice.account })
    const credited = (await vault.read.totalXPrizeAccumulated()) - before

    assert.equal(credited, payment, 'a 1:1 token must still credit 100%')
  })
})
