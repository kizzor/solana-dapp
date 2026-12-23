
## §6.79 SESSION 62 (2026-12-19) — keeper price feed for FunnelMarket.ethPriceInUsd

- Owner's design: `FunnelMarket.ethPriceInUsd` (USD per ETH at 8 dp, used to price voted coins at settlement) was owner-set only. Added a keeper job so it tracks the WETH/USDG pool.
- Contract `contracts/FunnelMarket.sol`: added `authority` field (defaults to deployer), `onlyAuthority` modifier (authority || owner), `setAuthority` setter (onlyOwner), `AuthorityUpdated` event; `setEthPriceInUsd` is now `onlyAuthority`. Owner can still set it; the keeper (authority key) can write it.
- `lib/keeper.ts`: `Market` now carries `ethUsd8dp` (WETH/USD at 8 dp from the WETH/USDG pool); new `funnelPriceStep` writes `FunnelMarket.ethPriceInUsd` with the same sanity band (0.10 .. 1,000,000 USD) and 100 bps dead band; added to `runKeeper`. Fail-closed: zero address, missing pool, out-of-band, or unset `FUNNEL_MARKET_ADDRESS` skips.
- `lib/funnel-abi.ts`: added `authority`, `setEthPriceInUsd`, `setAuthority` entries.
- `scripts/deploy-live.ts`: wires `FunnelMarket.authority` to the admin (deployer/authority) key.
- Gate: compile 0 (1 file) · 133 tests passing · tsc 0. Build not re-run (dev server kept).
- Still open from §6.78.4: local harness redeploy + browser verify of fixed-pot flow; graduated-coin settlement test (v4 pool path); exact-output swap behaviour in LaunchFeeHook; UI visual check; ROUND_WAIT_SECONDS confirm (60 s); gas reimbursement decision.

### 6.79.4 ⏸ RESUME HERE (supersedes §6.78.4)
- **Next actions:** (1) local harness redeploy (`scripts/deploy-local.ts` → new bytecode) + restart `next dev` with regenerated `next-env.sh`; mint → vote → run a round to FH3 or draw 59, confirm pot = mint 99% + funnel + voted CASINO before draw 1 and `FunnelView` shows "Final pot this round"; (2) keeper price feed done this session; (3) graduated-coin settlement test (v4 pool path); (4) exact-output swap behaviour in `LaunchFeeHook`; (5) UI visual check; (6) confirm `ROUND_WAIT_SECONDS = 60`; (7) gas reimbursement decision.
- **Repo:** `markdowns/solana-dapp`, branch `main`, HEAD `a448403`. All §6.71–§6.79 work uncommitted. Production `www.ransomematrix.xyz` still serves the old build. Never rebuild from HEAD.
- **Session rules:** never read/print `.env*` or secrets; never open `markdowns/solana-dapp/freebuff.md`; never `git add -A`; stage only listed paths; test before commit; update this resume block every session; write simple English.
- **Dev server caution:** `npm run build` while `next dev` runs wipes `.next`; restart `npm run dev` after a build.
- **Gate command:** `npx hardhat compile`, `npx hardhat test`, `npx tsc --noEmit`, `npm run build`. Last gate (session 62): compile 0, 133 tests passing, tsc 0.

## §6.80 SESSION 63 (2026-12-19) — 10M funnel lock at graduation + graduated-only voting

- Supply confirmed: every `LaunchToken` mints a fixed 1,000,000,000 (1e9) tokens at launch.
- `contracts/LaunchCurve.sol`: `graduate()` now locks 10,000,000 tokens into `FunnelMarket` (creditCoin, source "graduation-lock") before migrating the rest; pool seeding and the graduator's locked remainder drop by 10M accordingly.
- `contracts/FunnelMarket.sol`: `vote()` now requires the coin's curve to have graduated (`FunnelMarket: coin not graduated`); only graduated coins can be voted for jackpot funding.
- Tests updated: funnel-market launches now graduate coins before voting; launch-v4 graduation locked-remainder assertion reduced by 10M.
- Gate: compile 0, 133 tests passing, tsc 0.

## §6.81 SESSION 64 (2026-12-19) — FunnelView chat interface

- Added `components/raffle/FunnelChat.tsx`: common room chat with a users list, per-user DM toggle, and block/unblock per user. Messages sync across tabs via BroadcastChannel and persist in localStorage.
- FunnelView now renders the chat section; coins list and voted coins are separate sections; vote section unchanged.
- Added CSS for `.rf-funnel-chat*`.
- Gate: tsc 0. Visual check still open.

## §6.82 SESSION 65 (2026-12-19) — FunnelView redesign to match target UI

- Rebuilt FunnelView layout: banner, two columns (voted coins + all coins table), bottom chat/users panels.
- FunnelChat restyled: chat left, users right, live status, tags, emoji/attach icons, filter box.
- Added CSS for new classes. Gate: tsc 0. Visual check still open.

## §6.83 SESSION 66 (2026-12-20) — harness redeployed on the current tree; fixed-pot flow verified on-chain; FunnelView layout checked

- Harness rebuilt (the four steps of §6.65): `npx hardhat node` (log `.tmp-explore/node-s62.log`, PID 14188), `npx hardhat run scripts/deploy-local.ts --network localhost` (full stack incl. FunnelMarket `0xc6e7df5e…4e7d`), `npx hardhat run scripts/seed-launchpad.ts --network localhost` (TUBE graduated, RANSOM and CVL on curve), `.tmp-explore/next-env.sh` regenerated (19 vars) and `next dev` on `:3000` (`.tmp-explore/dev-s62.log`, `/raffle` 200). Both servers left running.
- Fixed-pot flow verified on that chain: `npx hardhat run .tmp-explore/verify-s62.ts --network localhost` → `HARNESS VERIFY PASS`.
  - 1 ticket = 1 X_TEST → prize pot +0.99 (99%).
  - 1 vote for graduated TUBE → `coinsToSell` 18,301.61 TUBE.
  - `ethPriceInUsd` zeroed in storage (`hardhat_setStorageAt`, slot 9) → `startRound` reverted with `FunnelMarket: no ETH price`; `isDrawing` stayed false, `roundSettled` false.
  - price restored → `startRound` succeeded: prize pot 0.99 → 1.485277208513509 X_TEST, TUBE funnel reserve 12,462,202.75 → 12,443,956.05, funnel reserve 0, `potAtStart` = 1.485277208513509 = `potNow`; draw 1 then ran with `potAtStart` unchanged.
- FunnelView visual check at 1440×900 and 390×844 (`.tmp-explore/funnel-s66.cjs`; screenshots `.tmp-explore/funnel-s66-desktop.png`, `.tmp-explore/funnel-s66-mobile.png`): drawer opens from FUNNEL VIEW; shows banner (prize pot now 1 $CASINO, funnel reserve 0), VOTED COINS, ALL COINS table with the 3 seeded coins and MCAP, COMMON ROOM chat and USERS list; no horizontal overflow; the only console error is the pre-existing 404 `/favicon.ico`.
- Seen, not changed: ALL COINS price column shows `0.00` and 24H VOL rounds to whole ETH; VOTED COINS was empty because the cast vote belongs to round 1 (already drawing) and the view reads the open round (round 2) — correct under the waiting-round rule.
- §6.79.4 item 3 (graduated-coin settlement test): covered since §6.80 — `vote()` requires a graduated coin and `test/funnel-market.test.ts` `launchCoin()` graduates every coin, so the suite already settles via the v4 pool path.
- No source file changed this session (only `.tmp-explore/` scripts). No secret read or written, no commit, no deploy.

### 6.83.1 ⏸ RESUME HERE (supersedes §6.79.4)
- **Harness (running now, ephemeral):** node `8545` (PID 14188) + `next dev` `:3000`; if either stops, repeat the four steps of §6.65 and regenerate `.tmp-explore/next-env.sh` (19 vars, incl. `NEXT_PUBLIC_FUNNEL_MARKET_ADDRESS`, `NEXT_PUBLIC_LOCAL_FAUCET=true`).
- **Next actions:**
  1. Exact-output swap behaviour in `LaunchFeeHook` (untested) — add a test.
  2. Owner: confirm `ROUND_WAIT_SECONDS = 60` is the wanted waiting time (constant, not owner-settable).
  3. Owner: decide whether the pot must reimburse transaction gas (needs a native-ETH reserve in the vault; not built).
  4. Owner: browser mint with a real wallet is still unplayed; open `http://localhost:3000/raffle`, use `Get test X` (5 ETH + 25,000 X_TEST), mint and vote.
  5. Optional polish: FunnelView ALL COINS price column shows `0.00` and 24H VOL rounds to whole ETH.
- **Repo:** `markdowns/solana-dapp`, branch `main`, HEAD `a448403`. All §6.71–§6.82 work is uncommitted. Production `www.ransomematrix.xyz` still serves the old build. Never rebuild from HEAD.
- **Session rules:** never read/print `.env*` or secrets; never open `markdowns/solana-dapp/freebuff.md`; never `git add -A`; stage only listed paths; test before commit; update this resume block every session; write simple English.
- **Dev server caution:** `npm run build` while `next dev` runs wipes `.next`; restart `npm run dev` after a build.
- **Gate command:** `npx hardhat compile`, `npx hardhat test`, `npx tsc --noEmit`, `npm run build`. Last gate (session 65): tsc 0. Last full gate (session 62): compile 0, 133 tests passing, tsc 0.

## §6.84 SESSION 67 (2026-12-20) — round start can never be blocked; treasury fee moved from mint to round start

- `contracts/RansomeVault.sol`: `depositPrize` and `depositPending` now credit 100% to the prize pool / pending reserve. No treasury fee at mint. Added `chargeRoundFee(sessionId, amount)` (onlyGame, nonReentrant) that moves `amount` from `prizePoolReserve` to `treasuryReserve` and emits `RoundFeeCharged`. `PROTOCOL_FEE_BPS` stays 100 (1%) but is now charged at round start only.
- `contracts/RansomeGame.sol` `startRound`: settlement is now best-effort. `IFunnelSettle(funnelMarket).settleRound(sessionId)` is wrapped in try/catch; a revert emits `FunnelSettlementFailed(sessionId)` and the round still starts with the minted funds. After releaseFunnelAll + releasePending + settlement, the 1% treasury fee is charged once on the funds sourced for the round: waiting mints (`roundMintedX[sessionId] - pendingBefore`) + the prize pool delta (pending release + funnel release + vote settlement).
- Tests updated: `test/game.test.ts` (fixed-pot values, new test "starts the round with the minted funds even when funnel settlement reverts", two win-allocation tests now read the pot after `startRound`), `test/ticket-price.test.ts` (100% at mint, 0 treasury), `test/funnel-market.test.ts` (potAtStart equals potAfter, fee already deducted).
- Gate: compile 0, 134 tests passing, tsc 0. No TS app source changed; running harness still has the old bytecode (redeploy needed to see the new flow).

### 6.84.1 ⏸ RESUME HERE (supersedes §6.83.1)
- **Harness (running now, ephemeral):** node `8545` (old PID 14188) redeployed with §6.84 bytecode + seeded (TUBE graduated, RANSOM, CVL); `next dev` `:3000` restarted with regenerated `.tmp-explore/next-env.sh` (log `.tmp-explore/dev-s67.log`, `/raffle` 200). New local addresses: game `0x4826533b4897376654bb4d4ad88b7fafd0c98528`, vault `0x95401dc811bb5740090279ba06cfa8fcf6113778`, funnelMarket `0xcd8a1c3ba11cf5ecfa6267617243239504a98d90`, X_TOKEN `0x9e545e3c0baab3e08cdfd552c960a1050f373042`. Regenerate env with `node .tmp-explore/gen-next-env.cjs` after any redeploy.
- **UI changes (working tree, uncommitted):**
  - `components/raffle/FunnelView.tsx` + `app/raffle/raffle.css`: removed the top info banner and pot subtitle; header shows three small symbol badges next to FUNNEL VIEW (🏆 prize pool, 🌀 funnel reserve, 🪙 $CASINO round pot) with hover/aria text holding the numbers.
  - `components/raffle/FunnelChat.tsx` + `app/raffle/raffle.css`: users panel removed; the "LIVE (N online)" label in the Common room header is now a button that opens a users dropdown (filter, click user = DM, block/unblock, "USERS ONLINE"). Chat is fixed at the bottom of the funnel view: drawer `overflow: hidden`, columns scroll inside (`overflow-y: auto`), chat panel fixed height (`240px` desktop / `210px` mobile, max 40vh/38vh).
  - Checks: tsc 0, `/raffle` 200. Neither change was visually checked in a browser yet.
- **Next actions:**
  1. ~~Redeploy local harness~~ — done; owner can test at `http://localhost:3000/raffle`.
  1b. Visual check of the new Funnel View header badges, users dropdown next to LIVE, and bottom-fixed chat (desktop 1440x900 + mobile 390x844); fix any overflow or dropdown clipping.
  2. Exact-output swap behaviour in `LaunchFeeHook` (untested) — add a test.
  3. Owner: confirm `ROUND_WAIT_SECONDS = 60` is the wanted waiting time (constant, not owner-settable).
  4. Owner: decide whether the pot must reimburse transaction gas (needs a native-ETH reserve in the vault; not built).
  5. Owner: browser mint with a real wallet is still unplayed (headless cannot sign).
  6. Optional polish: FunnelView ALL COINS price column shows `0.00` and 24H VOL rounds to whole ETH.
- **Repo:** `markdowns/solana-dapp`, branch `main`, HEAD `a448403`. All §6.71–§6.84 work uncommitted. Production `www.ransomematrix.xyz` still serves the old build. Never rebuild from HEAD.
- **Session rules:** never read/print `.env*` or secrets; never open `markdowns/solana-dapp/freebuff.md`; never `git add -A`; stage only listed paths; test before commit; update this resume block every session; write simple English.
- **Dev server caution:** `npm run build` while `next dev` runs wipes `.next`; restart `npm run dev` after a build.
- **Gate command:** `npx hardhat compile`, `npx hardhat test`, `npx tsc --noEmit`, `npm run build`. Last gate (session 67): compile 0, 134 tests passing, tsc 0.

## §6.85 SESSION 68 (2026-12-23) — FunnelView visual check done; exact-output swap path in LaunchFeeHook tested and fixed

- Desktop `deepseek.md` is the stale session 61 copy (its own note points to the repo-local file). Resumed from this file, §6.84.1.
- Harness rebuilt (node `8545`, `deploy-local.ts`, `seed-launchpad.ts`, `gen-next-env.cjs`, `next dev` `:3000`, `/raffle` 200): logs `.tmp-explore/node-s68.log` and `.tmp-explore/dev-s68.log`. New local addresses: game `0x2279b7a0a67db372996a5fab50d91eaa73d2ebe6`, vault `0x5fc8d32690cc91d4c39d9d3abcbd16989f875707`, funnelMarket `0xc6e7df5e7b4f2a278906862b61205850344d4e7d`, X_TOKEN `0x5fbdb2315678afecb367f032d93f642f64180aa3`.
- **Action 1b — FunnelView visual check (`.tmp-explore/funnel-s68.cjs`, screenshots `.tmp-explore/funnel-s68-{desktop,mobile}{,-users}.png`):** desktop 1440×900 and mobile 390×844. Header shows three symbol badges (trophy / funnel / coin) with hover+aria numbers; LIVE (1 online) opens the users dropdown fully inside viewport and drawer at both sizes; chat panel sits at the drawer bottom (desktop 240 px, mobile 210 px), columns scroll inside, no horizontal overflow; only console error is the pre-existing `/favicon.ico` 404. No CSS/TSX change needed.
- **Action 2 — exact-output swaps:** added test-only `contracts/mocks/ExactOutSwapHarness.sol` (unlock callback for buy-exact-out and sell-exact-out) and two tests in `test/launch-v4.test.ts`.
  - Exact-output sell already took the 1% fee in ETH (70% creator / 30% FeeCollector pending) — test passes as written.
  - Exact-output buy took **zero fee** (afterSwap legacy branch read `delta.amount0()` as ETH out; on a buy it is ETH in). Fixed in `contracts/LaunchFeeHook.sol` `afterSwap`: new branch for `zeroForOne && amountSpecified > 0` takes the 1% fee in ETH from the input side (full fee in ETH via `_distribute`, same as exact-output sell) and returns the unspecified hook delta. Buyer still receives the exact coin amount.
- Gate: compile 0, **136 tests passing**, tsc 0. `npm run build` not re-run (dev server kept alive; restart `npm run dev` after a build).
- Note: the running local node was deployed before the hook fix, so its pool hook has the old bytecode. Redeploy the harness to test exact-output swaps on the node (the app router is exact-input only). No live deploy; nothing committed.

### 6.85.1 ⏸ RESUME HERE (supersedes §6.84.1)
- **Harness (running, ephemeral):** node `8545` + `next dev` `:3000`; if stopped, repeat node → `deploy-local.ts` → `seed-launchpad.ts` → `node .tmp-explore/gen-next-env.cjs` → `npm run dev`. Regenerate env after any redeploy. Visual-check script: `.tmp-explore/funnel-s68.cjs`.
- **Next actions:**
  1. Owner: confirm `ROUND_WAIT_SECONDS = 60` is the wanted waiting time (constant, not owner-settable).
  2. Owner: decide whether the pot must reimburse transaction gas (needs a native-ETH reserve in the vault; not built).
  3. Owner: browser mint with a real wallet is still unplayed (headless cannot sign).
  4. Optional polish: FunnelView ALL COINS price column shows `0.00` and 24H VOL rounds to whole ETH.
  5. Redeploy local harness if exact-output swaps should be tried on the node; any future live `LaunchFeeHook` deployment must include the §6.85 fix.
- **Repo:** `markdowns/solana-dapp`, branch `main`. §6.71–§6.85 committed at `1bc25f3` and pushed to `origin/main` (session 68). `vercel.json` cron cleared at `b15080c` because Vercel Hobby rejects the every-minute `* * * * *` schedule. Production `www.ransomematrix.xyz` now serves the new build (deployed session 68 with `npx vercel --prod`). `/api/keeper` returns 401 without the secret; keeper needs an external scheduler until a Pro plan cron is available. Untracked debug images/scripts and `.tmp-*` stay out of git. Never rebuild from HEAD.
- **Session rules:** never read/print `.env*` or secrets; never open `markdowns/solana-dapp/freebuff.md`; never `git add -A`; stage only listed paths; test before commit; update this resume block every session; write simple English.
- **Dev server caution:** `npm run build` while `next dev` runs wipes `.next`; restart `npm run dev` after a build.
- **Gate command:** `npx hardhat compile`, `npx hardhat test`, `npx tsc --noEmit`, `npm run build`. Last gate (session 68): compile 0, 136 tests passing, tsc 0, Vercel production build passed.
