// Types for qr.mjs, which is vendored unchanged from Evolve Health (see THIRD_PARTY.json). This file is Fairground's own.
export interface QrCode {
  size: number;
  version: number;
  mask: number;
  modules: boolean[][];
}
export function encodeQr(
  input: string | Uint8Array,
  options?: { ecl?: 'L' | 'M' | 'Q' | 'H'; mask?: number; minVersion?: number },
): QrCode;
