import type { Address, Hex } from 'viem';

import {
  EcrecoverRatifierUtils,
  midnightAbi,
  Offer,
  OfferUtils,
  Payload,
  TakeAmountsLib,
  Tree,
} from '@morpho-org/midnight-sdk';
import { morphoViemExtension } from '@morpho-org/morpho-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { BlueBuyCallbackFactoryAbi } from '@repo/contracts';
import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  http,
  isAddressEqual,
  keccak256,
  maxUint256,
  pad,
  parseAbiParameters,
  publicActions,
  toHex,
  zeroAddress,
} from 'viem';
import { base } from 'viem/chains';

import type { AnvilHandle } from './anvil';
import type { RouterApiHandle } from './router-api';

import {
  ANVIL_BORROWER_ACCOUNT,
  ANVIL_DEFAULT_ACCOUNT,
  ANVIL_TAKER_ACCOUNT,
  CBBTC,
  ECRECOVER_RATIFIER,
  MARKET,
  MARKET_ID,
  USDC,
} from './constants';

const TOKEN_BALANCE_STORAGE_SLOT = 9n;
const TAKER_COLLATERAL = 100_000_000n;

const tokenBalanceStorageKey = (account: Address) =>
  keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256'), [
      account,
      TOKEN_BALANCE_STORAGE_SLOT,
    ]),
  );

/** Sets a USDC or cbBTC balance through the pinned token storage-layout fixture. */
export const setTokenBalance = (
  anvil: AnvilHandle,
  { token, account, amount }: { token: Address; account: Address; amount: bigint },
) =>
  anvil.client.setStorageAt({
    address: token,
    index: tokenBalanceStorageKey(account),
    value: pad(toHex(amount), { size: 32 }),
  });

/** Creates a `BlueBuyCallback` owned by `owner` through the chain's registered factory. */
export const createBlueBuyCallback = async (anvil: AnvilHandle, owner: Address) => {
  const wallet = createWalletClient({
    account: ANVIL_DEFAULT_ACCOUNT,
    chain: base,
    transport: http(anvil.rpcUrl),
  });
  const { request, result } = await anvil.client.simulateContract({
    account: ANVIL_DEFAULT_ACCOUNT,
    address: getChainAddress(base.id, 'midnightBlueBuyCallbackFactory'),
    abi: BlueBuyCallbackFactoryAbi,
    functionName: 'createBlueBuyCallback',
    args: [owner, keccak256(toHex('quoter-bot callback e2e'))],
  });
  const receipt = await anvil.client.waitForTransactionReceipt({
    hash: await wallet.writeContract(request),
  });
  if (receipt.status !== 'success') throw new TypeError('Callback creation reverted');
  return result;
};

type FixtureAccount = typeof ANVIL_TAKER_ACCOUNT;

const fixtureWallet = (anvil: AnvilHandle, account: FixtureAccount) =>
  createWalletClient({ account, chain: base, transport: http(anvil.rpcUrl) })
    .extend(publicActions)
    .extend(morphoViemExtension({ supportSignature: true, supportDeployless: true }));

type FixtureWallet = ReturnType<typeof fixtureWallet>;
type ActiveOffer = Awaited<ReturnType<RouterApiHandle['activeOffers']>>[number];

const confirmed = async (wallet: FixtureWallet, hash: Hex, what: string) => {
  const receipt = await wallet.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new TypeError(`${what} reverted`);
  return receipt;
};

const sendRequirements = async (
  wallet: FixtureWallet,
  requirements: readonly unknown[],
  what: string,
) => {
  for (const requirement of requirements) {
    if (typeof requirement === 'object' && requirement !== null && 'sign' in requirement)
      throw new TypeError(`Unexpected signing requirement for ${what}`);
    const { to, data, value } = requirement as { to: Address; data: Hex; value?: bigint };
    await confirmed(
      wallet,
      await wallet.sendTransaction({ to, data, value }),
      `${what} requirement`,
    );
  }
};

const approveMidnight = async (wallet: FixtureWallet, token: Address, what: string) =>
  confirmed(
    wallet,
    await wallet.writeContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [MARKET.midnight, maxUint256],
    }),
    `${what} approval`,
  );

const authorizeRatifier = async (wallet: FixtureWallet, what: string) =>
  confirmed(
    wallet,
    await wallet.writeContract({
      address: MARKET.midnight,
      abi: midnightAbi,
      functionName: 'setIsAuthorized',
      args: [ECRECOVER_RATIFIER, true, wallet.account.address],
    }),
    `${what} authorization`,
  );

/** Signs and publishes a fixture maker's own tree; the bot under test never signs this way. */
const publishFixtureTree = async (wallet: FixtureWallet, tree: Tree, what: string) => {
  const typedData: Parameters<FixtureAccount['signTypedData']>[0] =
    EcrecoverRatifierUtils.typedData({
      tree,
      chainId: base.id,
    });
  const signature = await wallet.account.signTypedData(typedData);
  const items = await EcrecoverRatifierUtils.ratify({
    tree,
    account: wallet.account.address,
    signature,
  });
  return confirmed(
    wallet,
    await wallet.sendTransaction({
      to: getChainAddress(base.id, 'midnightMempool'),
      data: await Payload.encode(items),
    }),
    `${what} publication`,
  );
};

const supplyTakerCollateral = async (anvil: AnvilHandle, wallet: FixtureWallet, what: string) => {
  const account = wallet.account.address;
  await setTokenBalance(anvil, { token: CBBTC, account, amount: TAKER_COLLATERAL });
  const midnight = wallet.morpho.midnight(base.id);
  const supply = midnight.supplyCollateral({
    accountAddress: account,
    marketData: await midnight.getMarketData(MARKET_ID),
    collateralAssets: TAKER_COLLATERAL,
  });
  await sendRequirements(wallet, await supply.getRequirements(), `${what} collateral supply`);
  await confirmed(
    wallet,
    await wallet.sendTransaction(supply.buildTx()),
    `${what} collateral supply`,
  );
};

const settlementFee = async (wallet: FixtureWallet) => {
  const [marketData, block] = await Promise.all([
    wallet.morpho.midnight(base.id).getMarketData(MARKET_ID),
    wallet.getBlock({ blockTag: 'latest' }),
  ]);
  return marketData.getSettlementFee(marketData.timeToMaturity(block.timestamp));
};

/** The fixture account's own take of `units` from one Router item, sent straight to Midnight. */
const takeCalldata = (wallet: FixtureWallet, item: ActiveOffer, units: bigint) => {
  const offer = OfferUtils.toStruct({ offer: item.offer });
  const taker = wallet.account.address;
  return {
    to: MARKET.midnight,
    data: encodeFunctionData({
      abi: midnightAbi,
      functionName: 'take',
      args: [
        offer,
        item.ratifierData,
        units,
        taker,
        offer.buy ? taker : zeroAddress,
        zeroAddress,
        '0x',
      ],
    }),
  };
};

/** Supplies cbBTC collateral and sells `target` into a maker-lend offer, as a borrower would. */
const borrowFromOffer = async (
  anvil: AnvilHandle,
  wallet: FixtureWallet,
  { item, target }: { item: ActiveOffer; target: bigint | { units: bigint } },
) => {
  await supplyTakerCollateral(anvil, wallet, 'Taker');
  const units =
    typeof target === 'bigint'
      ? TakeAmountsLib.sellerAssetsToUnits({
          offer: OfferUtils.toStruct({ offer: item.offer }),
          targetSellerAssets: target,
          settlementFee: await settlementFee(wallet),
        })
      : target.units;
  return confirmed(
    wallet,
    await wallet.sendTransaction(takeCalldata(wallet, item, units)),
    'Maker-lend take',
  );
};

/**
 * Executes a real partial or full maker-lend fill on the forked Midnight contract.
 * @param anvil - Running Base fork.
 * @param router - Stateful HTTP Router boundary indexing published payloads.
 * @param target - Positive USDC assets borrowed from the maker offer, or the exact credit units to
 * sell into it, which is how a take consumes all of a units cap.
 * @returns Successful fork transaction receipt.
 * @throws When the Router has no buy offer or any requirement, simulation, or transaction fails.
 * @remarks Funds only the disposable fork taker through a pinned token storage-layout fixture.
 */
export const takeMakerLend = async (
  anvil: AnvilHandle,
  router: RouterApiHandle,
  target: bigint | { units: bigint },
) => {
  const active = await router.activeOffers();
  const item = active.find((candidate) => OfferUtils.toStruct({ offer: candidate.offer }).buy);
  if (!item) throw new TypeError('Expected an active maker-lend offer');
  const wallet = fixtureWallet(anvil, ANVIL_TAKER_ACCOUNT);
  const receipt = await borrowFromOffer(anvil, wallet, { item, target });
  const block = await wallet.getBlock({ blockTag: 'latest' });
  const makerPosition = (
    await wallet.morpho.midnight(base.id).getPositionData({
      marketId: MARKET_ID,
      accountAddress: OfferUtils.toStruct({ offer: item.offer }).maker,
      parameters: { blockNumber: block.number },
    })
  ).accrueInterest(block.timestamp);
  return { receipt, makerPosition };
};

/** Repays the fork taker's real Midnight debt so maker credit becomes fully withdrawable. */
export const repayTakerDebt = async (anvil: AnvilHandle) => {
  await setTokenBalance(anvil, {
    token: USDC,
    account: ANVIL_TAKER_ACCOUNT.address,
    amount: 2_000_000_000n,
  });
  const wallet = fixtureWallet(anvil, ANVIL_TAKER_ACCOUNT);
  await approveMidnight(wallet, USDC, 'Taker repayment');
  const marketData = await wallet.morpho.midnight(base.id).getMarketData(MARKET_ID);
  return confirmed(
    wallet,
    await wallet.writeContract({
      address: MARKET.midnight,
      abi: midnightAbi,
      functionName: 'repay',
      args: [marketData.params, 500_000_000n, ANVIL_TAKER_ACCOUNT.address, zeroAddress, '0x'],
    }),
    'Taker repayment',
  );
};

/**
 * Redeems all maker credit through the real SDK and forked Midnight contract.
 * @param anvil - Running Base fork.
 * @param maker - Maker account bound to the production runtime.
 * @returns Successful redemption receipt, or undefined when no credit remains.
 */
export const redeemMakerCredit = async (
  anvil: AnvilHandle,
  maker: typeof import('./constants').ANVIL_DEFAULT_ACCOUNT,
) => {
  const wallet = createWalletClient({ account: maker, chain: base, transport: http(anvil.rpcUrl) })
    .extend(publicActions)
    .extend(morphoViemExtension({ supportSignature: true, supportDeployless: true }));
  const midnight = wallet.morpho.midnight(base.id);
  const block = await wallet.getBlock({ blockTag: 'latest' });
  const position = (
    await midnight.getPositionData({
      marketId: MARKET_ID,
      accountAddress: maker.address,
      parameters: { blockNumber: block.number },
    })
  ).accrueInterest(block.timestamp);
  if (position.credit === 0n) return undefined;
  const hash = await wallet.sendTransaction(
    midnight.redeem({ accountAddress: maker.address, positionData: position }).buildTx(),
  );
  const receipt = await wallet.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new TypeError('Maker credit redemption reverted');
  return receipt;
};

const seedExternalMakerCredit = async (anvil: AnvilHandle, router: RouterApiHandle) => {
  const wallet = fixtureWallet(anvil, ANVIL_TAKER_ACCOUNT);
  const marketData = await wallet.morpho.midnight(base.id).getMarketData(MARKET_ID);
  await setTokenBalance(anvil, {
    token: USDC,
    account: ANVIL_TAKER_ACCOUNT.address,
    amount: 2_000_000n,
  });
  await approveMidnight(wallet, USDC, 'External maker seed');
  const tree = Tree.create([
    Offer.create({
      market: marketData.params,
      buy: true,
      maker: ANVIL_TAKER_ACCOUNT.address,
      tick: 6_744n,
      expiry: marketData.params.maturity,
      ratifier: ECRECOVER_RATIFIER,
      maxAssets: 1_000_000n,
      continuousFeeCap: BigInt(marketData.continuousFee),
    }),
  ]);
  await tree.mempoolValidate({ chainId: base.id, apiUrl: `${router.baseUrl}/v0/midnight` });
  await publishFixtureTree(wallet, tree, 'External maker seed');

  const item = (await router.activeOffers()).find((candidate) => {
    const offer = OfferUtils.toStruct({ offer: candidate.offer });
    return offer.buy && isAddressEqual(offer.maker, ANVIL_TAKER_ACCOUNT.address);
  });
  if (!item) throw new TypeError('Expected external maker seed offer');
  await borrowFromOffer(anvil, fixtureWallet(anvil, ANVIL_BORROWER_ACCOUNT), {
    item,
    target: 1_000_000n,
  });
};

/** Publishes one real external maker-sell offer at an exact tick through the mempool. */
export const publishMakerSell = async (
  anvil: AnvilHandle,
  router: RouterApiHandle,
  tick: bigint,
) => {
  const wallet = fixtureWallet(anvil, ANVIL_TAKER_ACCOUNT);
  await authorizeRatifier(wallet, 'External maker');
  await seedExternalMakerCredit(anvil, router);
  const marketData = await wallet.morpho.midnight(base.id).getMarketData(MARKET_ID);
  const tree = Tree.create([
    Offer.create({
      market: marketData.params,
      buy: false,
      maker: ANVIL_TAKER_ACCOUNT.address,
      tick,
      expiry: marketData.params.maturity,
      ratifier: ECRECOVER_RATIFIER,
      reduceOnly: true,
      maxUnits: 1_000_000n,
      continuousFeeCap: BigInt(marketData.continuousFee),
    }),
  ]);
  await tree.mempoolValidate({ chainId: base.id, apiUrl: `${router.baseUrl}/v0/midnight` });
  return publishFixtureTree(wallet, tree, 'External sell');
};

/** Clears the maker's USDC wallet balance through the pinned real-token storage fixture. */
export const clearMakerCash = (anvil: AnvilHandle) =>
  setTokenBalance(anvil, { token: USDC, account: ANVIL_DEFAULT_ACCOUNT.address, amount: 0n });

/**
 * Publishes a tree the fixture maker signs, after supplying cbBTC collateral so its non-reduce-only
 * sells borrow when taken.
 */
export const publishCollateralizedTree = async (anvil: AnvilHandle, tree: Tree) => {
  const wallet = fixtureWallet(anvil, ANVIL_TAKER_ACCOUNT);
  await authorizeRatifier(wallet, 'Fixture maker');
  await supplyTakerCollateral(anvil, wallet, 'Fixture maker');
  return publishFixtureTree(wallet, tree, 'Fixture tree');
};

/**
 * Prepares a lender's take of the first active sell offer, funding and approving it, without
 * sending the take itself.
 * @returns A function that sends the take, rejecting when its gas estimate reverts.
 */
export const prepareMakerBorrowTake = async (
  anvil: AnvilHandle,
  router: RouterApiHandle,
  assets: bigint,
) => {
  const active = await router.activeOffers();
  const item = active.find((candidate) => !OfferUtils.toStruct({ offer: candidate.offer }).buy);
  if (!item) throw new TypeError('Expected an active maker-borrow offer');
  await setTokenBalance(anvil, {
    token: USDC,
    account: ANVIL_BORROWER_ACCOUNT.address,
    amount: assets,
  });
  const wallet = fixtureWallet(anvil, ANVIL_BORROWER_ACCOUNT);
  await approveMidnight(wallet, USDC, 'Maker-borrow take');
  const offer = OfferUtils.toStruct({ offer: item.offer });
  const transaction = takeCalldata(
    wallet,
    item,
    TakeAmountsLib.buyerAssetsToUnits({
      offer,
      targetBuyerAssets: assets,
      settlementFee: await settlementFee(wallet),
    }),
  );
  return { offer, send: () => wallet.sendTransaction(transaction) };
};
