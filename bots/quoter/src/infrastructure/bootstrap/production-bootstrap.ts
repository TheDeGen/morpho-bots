import { type Offer, Tree, type TreeCreateParams } from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { midnightTreeWitness } from '@repo/validators';
import { type Address, type Hex, isAddressEqual } from 'viem';

import type { WorldOwnership } from '../../application/engine/world';
import type { ConfigService } from '../../config/config.service';
import type { SupportedChainId } from '../../config/supported-chains.utils';
import type { BootstrapOffer } from '../../domain/position-bootstrap';
import type { WorldReads } from '../engine/world-reads';
import type { ReadClient } from '../provider/read-clients';

import { prepareBootstrap } from '../../application/engine/bootstrap-preparation';
import { ratifierType } from '../../config/supported-chains.utils';
import { remainingBuyAssets } from '../../domain/offer-cap';
import { BootstrapAdapterError } from '../../errors';
import { readPreparation } from '../engine/quoter-sources';
import {
  validateBootstrapMempoolPayload,
  validateBootstrapMempoolPublication,
} from './bootstrap-mempool-validation.utils';

/**
 * The loan assets a bootstrap offer can spend, which a publication must reserve.
 * @param units - The offer's `maxUnits`.
 * @param tick - The offer's final protocol tick.
 * @returns The {@link remainingBuyAssets} bound of the units cap at `tick`, floored at one because
 * a publication that reserves nothing is refused.
 */
export const bootstrapLoanAssets = (units: bigint, tick: bigint) => {
  const assets = remainingBuyAssets({ kind: 'units', maximum: units }, 0n, [tick]);
  return assets > 0n ? assets : 1n;
};

/** The exact offer one bootstrap replacement publishes, or keeps when a live group already matches. */
export type BootstrapPreparation = {
  /** The resolved offer; absent when owned ladder liquidity covers it or no clear tick fits. */
  offer?: BootstrapOffer;
  /** A live group whose remaining cap, tick, and fee cap already match, kept instead. */
  retainedGroupId?: Hex;
  publication?: {
    groupId: Hex;
    tick: bigint;
    continuousFeeCap?: bigint;
    witness: TreeCreateParams;
  };
};

/** The bootstrap's publication preparation and its post-ratification check. */
export type BootstrapAdapters = {
  /**
   * Prepares the offer that replaces a market's bootstrap groups.
   * @throws When the book, projection, or Mempool validation cannot prove a safe publication.
   */
  prepareReplacement: (parameters: {
    marketId: Hex;
    /** The world block the decision read; no older head is prepared at. */
    block: number;
    desiredOffer: BootstrapOffer;
    /** What the maker holds as the preparation starts. */
    ownership: WorldOwnership;
  }) => Promise<BootstrapPreparation>;
  /** Checks a Setter publication's exact payload after its ratification lands. */
  validateRatified: (payload: Hex) => Promise<void>;
};

/**
 * Builds a bootstrap offer's one-offer tree and proves it publishable: a buy by `maker` in
 * `loanAsset` on this chain's Midnight, under a canonical ratifier, reserving a positive amount,
 * read through a client on this chain, that the Mempool API accepts.
 * @param parameters - The offer, the expected maker, chain, client chain and loan asset, the loan
 * assets it reserves beside those already reserved, and the Midnight API base URL.
 * @returns The tree and the offer's consumption group.
 * @throws `BootstrapAdapterError` `mempool-validation` for any other offer, before any request;
 * otherwise what the Mempool API validation throws.
 */
export const publishableBootstrapTree = async (parameters: {
  offer: Offer;
  maker: Address;
  chainId: SupportedChainId;
  clientChainId: number | undefined;
  loanAsset: Address;
  loanAssets: bigint;
  reservedLoanAssets: bigint;
  apiUrl: string;
}) => {
  const { chainId } = parameters;
  const refused = new BootstrapAdapterError('mempool-validation');
  if (parameters.clientChainId !== chainId) throw refused;
  if (parameters.loanAssets <= 0n || parameters.reservedLoanAssets < 0n) throw refused;
  const tree = Tree.create([parameters.offer]);
  const [published] = tree.offers;
  if (!published) throw refused;
  const market = 'params' in published.market ? published.market.params : published.market;
  if (!published.buy) throw refused;
  if (!isAddressEqual(published.maker, parameters.maker)) throw refused;
  if (market.chainId !== BigInt(chainId)) throw refused;
  if (!isAddressEqual(market.midnight, getChainAddress(chainId, 'midnight'))) throw refused;
  if (!isAddressEqual(market.loanToken, parameters.loanAsset)) throw refused;
  if (ratifierType(published.ratifier, chainId) === undefined) throw refused;
  await tree.mempoolValidate({ chainId, apiUrl: parameters.apiUrl });
  return { tree, groupId: published.group };
};

/**
 * Composes the bootstrap's publication preparation over its own fresh read.
 * @param config - Fully validated runtime configuration.
 * @param context - The world reads a preparation makes, and the process's shared chain read client.
 * @returns The bootstrap's preparation and ratified-payload validation adapters.
 * @remarks No provider request occurs while this function constructs the adapters.
 */
export const createProductionBootstrapAdapters = (
  config: ConfigService,
  context: { reads: WorldReads; client: ReadClient },
): BootstrapAdapters => {
  const maker = config.identity.maker;
  const apiUrl = `${config.morphoApiBaseUrl}/v0/midnight`;

  /**
   * Resolves the exact offer a bootstrap replacement would publish, against the complete book, as
   * if the market's groups were already cancelled, and validates it as a one-offer tree: a buy by
   * the maker on this chain's Midnight, in the configured loan asset, under a canonical ratifier,
   * that the Mempool API accepts.
   */
  const prepareReplacement: BootstrapAdapters['prepareReplacement'] = async (request) => {
    const bounds = config.bootstrap.find((item) => item.marketId === request.marketId);
    if (!bounds) throw new BootstrapAdapterError('negative-spread');
    const reading = await readPreparation({
      reads: context.reads,
      ownership: request.ownership,
      marketId: request.marketId,
      atLeastBlock: BigInt(request.block),
      adapterError: BootstrapAdapterError,
    });
    const prepared = prepareBootstrap({
      reading,
      request,
      config: bounds,
      maker,
      ratifier: config.setup.ratifier,
      v0OfferGroupIds: config.v0OfferGroupIds,
      callback: config.callback,
    });
    if (!('created' in prepared)) return prepared;
    const { offer, created } = prepared;
    const { tree, groupId } = await validateBootstrapMempoolPublication(() =>
      publishableBootstrapTree({
        offer: created,
        maker,
        chainId: config.chainId,
        clientChainId: context.client.chain?.id,
        loanAsset: config.setup.loanAsset,
        loanAssets: bootstrapLoanAssets(offer.assets, created.tick),
        reservedLoanAssets: prepared.reservedLoanAssets,
        apiUrl,
      }),
    );
    return {
      offer,
      publication: {
        groupId,
        tick: created.tick,
        ...(created.continuousFeeCap === undefined
          ? {}
          : { continuousFeeCap: created.continuousFeeCap }),
        witness: midnightTreeWitness(tree),
      },
    };
  };

  return {
    prepareReplacement,
    validateRatified: (payload) =>
      validateBootstrapMempoolPayload({ chainId: config.chainId, baseUrl: apiUrl, payload }),
  };
};
