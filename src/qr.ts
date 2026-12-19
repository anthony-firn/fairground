/** QR codes for payment links: Evolve Health's encoder (vendor/evolve-health-qr), byte mode, error correction M. */
import { encodeQr } from '../vendor/evolve-health-qr/qr.mjs';

/** `text` as a QR code in an SVG image URL, with a white border `margin` modules wide. Throws if the text is too long. */
export function qrDataUrl(text: string, margin = 2): string {
  const { size, modules } = encodeQr(text, { ecl: 'M' });
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y][x]) continue;
      let run = 1;
      while (x + run < size && modules[y][x + run]) run++;
      d += `M${x + margin} ${y + margin}h${run}v1h-${run}z`;
      x += run - 1;
    }
  }
  const n = size + margin * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges">`
    + `<rect width="${n}" height="${n}" fill="#fff"/><path d="${d}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
