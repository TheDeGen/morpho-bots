import { DETERMINISTIC_DEPLOYMENT_PROXY } from '@morpho-org/viem-dlc/solidity';
import {
  type Abi,
  concatHex,
  encodeDeployData,
  type EncodeDeployDataParameters,
  getContractAddress,
  zeroAddress,
} from 'viem';

/** Every pinned singleton address was derived with this salt: changing it moves them all. */
const SALT = `${zeroAddress}51A1E51A1E51A1E51A1E51A1` as const;

/**
 * Where the deterministic deployment proxy deploys `bytecode` with `args`, and the proxy call that
 * deploys it there. Also a viem deployless read's `{ address, factory, factoryData }`.
 */
export const singleton = <const abi extends Abi | readonly unknown[]>(
  parameters: EncodeDeployDataParameters<abi>,
) => {
  const initcode = encodeDeployData<abi>(parameters);
  return {
    address: getContractAddress({
      opcode: 'CREATE2',
      from: DETERMINISTIC_DEPLOYMENT_PROXY,
      salt: SALT,
      bytecode: initcode,
    }),
    factory: DETERMINISTIC_DEPLOYMENT_PROXY,
    factoryData: concatHex([SALT, initcode]),
  };
};
