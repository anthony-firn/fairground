import { algorandUsdc, RAIL as ALGORAND_USDC } from './algorand.ts';
import type { Rail } from './rail.ts';

/** Rails a client accepts, by the id offers name them with. */
export const RAILS: Record<string, Rail> = { [ALGORAND_USDC]: algorandUsdc };

/** Whether `address` can be paid on `rail`: a rail this client accepts, and a valid address on it. */
export const payableAddress = (rail: string | undefined, address: string | undefined): boolean =>
  !!rail && !!address && !!RAILS[rail]?.isAddress(address);
