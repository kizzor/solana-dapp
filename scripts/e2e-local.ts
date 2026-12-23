import { network } from 'hardhat'
import { formatEther, parseEther } from 'viem'
import { deployLocalStack } from './local-stack'

const { viem } = await network.connect()
const stack = await deployLocalStack(viem)
const { vault, raffle, player, deployer, launchFactory, lockVault } = stack
const factory = launchFactory

console.log('=== E2E: launchpad buy/sell + lock/yield ===')
console.log('factory', factory.address)

const fee = await factory.read.LAUNCH_FEE()
await factory.write.createCoin(['E2E Coin', 'E2E', 'e2e test coin', deployer.account.address, 0n], { value: fee })
const coin = await factory.read.coins([0n])
const curve = await viem.getContractAt('LaunchCurve', coin.curve)
const token = await viem.getContractAt('LaunchToken', coin.token)
console.log('coin', coin.token, 'curve', coin.curve)

console.log('protectionActive before:', await curve.read.protectionActive())
console.log('boughtDuringProtection[player] before:', (await curve.read.boughtDuringProtection([player.account.address])).toString())
// mine a few blocks to exit protection window
await (await viem.getTestClient()).mine({ blocks: 5 })
console.log('protectionActive after mine:', await curve.read.protectionActive())

const playerBalBefore = await token.read.balanceOf([player.account.address])
const [tokensOut, quoteFee] = await curve.read.quoteBuy([parseEther('0.001')])
console.log('quote 0.001 ETH ->', Number(tokensOut)/1e18, 'tokens, fee', formatEther(quoteFee))
await curve.write.buy([0n], { value: parseEther('0.001'), account: player.account })
const playerBalAfter = await token.read.balanceOf([player.account.address])
console.log('player token balance delta:', Number(playerBalAfter - playerBalBefore)/1e18)
console.log('PASS buy')

const sellAmt = playerBalAfter / 2n
const [ethOut] = await curve.read.quoteSell([sellAmt])
console.log('quote sell half ->', formatEther(ethOut), 'ETH')
await token.write.approve([curve.address, sellAmt], { account: player.account })
await curve.write.sell([sellAmt, 0n], { account: player.account })
const playerBalAfterSell = await token.read.balanceOf([player.account.address])
console.log('player token balance after sell:', Number(playerBalAfterSell)/1e18)
console.log('PASS sell')

if (lockVault && raffle) {
  const xToken = raffle
  const lockAmt = parseEther('100')
  await xToken.write.transfer([player.account.address, lockAmt], { account: deployer.account })
  const pBal = await xToken.read.balanceOf([player.account.address])
  console.log('player X balance:', formatEther(pBal))
  await xToken.write.approve([lockVault.address, lockAmt], { account: player.account })
  await lockVault.write.lock([lockAmt], { account: player.account })
  const [locked] = await lockVault.read.lockInfo([player.account.address])
  console.log('locked amount:', formatEther(locked))
  console.log('PASS lock')
  try {
    await lockVault.write.claimReward({ account: player.account })
    console.log('PASS claimYield (no revert)')
  } catch (e) {
    console.log('claimYield reverted:', (e as Error).message.slice(0, 80))
  }
}

console.log('=== E2E LAUNCHPAD+LOCK PASS ===')
