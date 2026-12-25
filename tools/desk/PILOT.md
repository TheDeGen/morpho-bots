# Running the pilot

The pilot trades the desk's strategy with real money, through [`bots/quoter`](../../bots/quoter). It
answers what paper can't: how often the desk wins, and how rivals respond. Nothing here starts by
itself. Go through [READINESS.md](./READINESS.md) first.

## What it can lose

- **The wallet is the limit.** Use a new wallet that holds only the pilot's money. Anyone who gets its
  key can take all of it, and a bug could lose all of it.
- **It stops at a 5% loss.** Once its USDC and loans are worth less than 95% of the starting amount, it
  withdraws every offer and exits. Loans count at a fair rate worked out from Blue's, not at what anyone
  would pay today, so selling them in a hurry can cost more than that.
- **It never has more than 1,000 USDC at risk.** The quoter refuses a larger pilot. It never borrows,
  and sells only loans it holds.
- **It also stops** when any of its Markets loses money to bad debt, when its rates are over an hour overdue, and
  when the chain can't be read.
- **Loans take time to end.** After a stop, the wallet still holds its loans. They pay out at
  maturity, up to 120 days later, unless you resell them.
- **A dead server leaves its offers live for up to six hours.** A normal stop withdraws them, but a
  power cut can't, and neither can a bot whose RPC has been down for ten minutes, which exits. Every
  offer ends by itself six hours after it was published. Cancel them sooner as below.
- **It lends only against BTC and ETH.** Where the wallet still has loans in any other Market, the pilot
  sells or redeems them and lends no more.

## Before the first stage

You need a Linux server with 4 GB of memory and Docker, and a private RPC URL for Base, such as a free
one from Alchemy. The public endpoint is too slow for this.

1. Create a new wallet. Keep its key to yourself, and out of chats, screenshots and Git.
2. Send it the stage's USDC on Base, and about 5 USD of ETH on Base for gas.
3. Let Midnight move the wallet's USDC, and let its signature checker act for the wallet. With
   [Foundry](https://getfoundry.sh), which asks for the key without showing it:

   ```sh
   cast send 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 'approve(address,uint256)' \
     0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A 1000000000000 --rpc-url "$RPC_URL" --interactive
   cast send 0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A 'setIsAuthorized(address,bool,address)' \
     0xd6e70365C8E8DDa9a4ca662C07bbE663b017755E true YOUR_ADDRESS --rpc-url "$RPC_URL" --interactive
   ```

4. Write the configuration for the BTC and ETH Markets that traded most this week:

   ```sh
   cd tools/desk
   bun run --silent desk pilot YOUR_ADDRESS --capital 100 > ../../bots/quoter/quoter-bot.yaml
   ```

5. In `bots/quoter`, put the two secrets in `.env.pilot`, then run `chmod 600 .env.pilot`:

   ```sh
   RPC_URL=https://...
   MAKER_PRIVATE_KEY=0x...
   ```

## The stages

Run these in `bots/quoter`, after `export BUILD_REVISION=$(git rev-parse HEAD)`. Shorten the command
with `alias pilot='docker compose -f docker-compose.pilot.yml'`.

**1. Watch.** Signs nothing. Leave `MAKER_PRIVATE_KEY` out of `.env.pilot` for this stage.

```sh
pilot run --build --rm pilot node dist/src/index.js --config /config.yaml --readonly ladder --monitor --verbose
```

`book.observed` shows the rates it would quote. Let it run for a day. Every setup check must pass.

**2. 100 USDC, for a few days.** Add the key, then:

```sh
pilot up -d --build
pilot logs -f
```

Once it runs, change `kernelEnrollment` to `enrolled` in `quoter-bot.yaml`. A later start refuses
otherwise, so that a lost record of its offers can't go unnoticed.

**3. 1,000 USDC, for two weeks.** Run `pilot down`, top up the wallet, write the configuration again
with `--capital 1000`, set `kernelEnrollment: enrolled`, and start it.

Markets mature, so write the configuration again every two weeks or so, with the pilot stopped. The
command keeps every Market in which the wallet still has loans, and refuses while one that matured is
waiting to be redeemed. Don't remove those by hand: the pilot would stop reselling them, and counting
them toward the 95%.

If it stopped with `loss-factor-moved`, borrowers in one of its Markets defaulted. Its log names the
Market. It won't start again with that Market until you accept the loss, as the quoter's
[loss-factor guard](../../bots/quoter/README.md#loss-factor-guard) explains.

## Stopping

```sh
pilot down
```

This withdraws every offer first, and can take a few minutes. If the server died, or to be sure that
nothing is left:

```sh
pilot run --rm pilot node dist/src/index.js --config /config.yaml invalidate
```

Never add `-v` to `down` while offers may be live: it erases the pilot's record of them.

## Judging it

At 1,000 USDC the backtest made about 6 USDC a week in the `cautious` case and 25 under `measured`
rivals. After two weeks, compare the pilot with the `normal` and `cautious` paper desks over the same
days. Raise the cap only if the pilot beat Blue after gas and landed between the two. If it did worse
than `cautious`, the simulator is wrong about something, so find out what before adding money.
