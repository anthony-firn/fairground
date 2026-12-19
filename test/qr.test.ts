import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { encodeQr } from '../vendor/evolve-health-qr/qr.mjs';
import { qrDataUrl } from '../src/qr.ts';

const link = 'https://www.evolvetech.dev/play/evolve-health/share/#n.4fLq2M3cQ0aZ9yXw1bVt6A.Zk3pQ8rT2sV9wX1yA4bC6d.https%3A%2F%2Fnode.example.org';

test('the vendored encoder reproduces matrices recorded from the qrcode package', () => {
  // Recorded from qrcode 1.5.4 for this link (byte mode, error level M), as in Evolve Health's own QR tests.
  const recorded: [number, string][] = [
    [0, '545b95b3e0bc78c02c89c1d39abd895195649f9a3226ea8b15eb88085a821a64'],
    [3, '412b2941f07c3f9cdeada4be4701a42a63851a38b43a26035c3bb73056ad41c8'],
    [5, 'ee58fb086fef0e7f1a93f7f0c603bfa23313e9312bf3d2d754bd301e2f9a3875'],
    [7, '2185476134d76d55026dff15076e5be0e51255fb91d0979518a6e22e2c3ca046'],
  ];
  for (const [mask, sha256] of recorded) {
    const q = encodeQr(link, { ecl: 'M', mask });
    assert.equal(q.version, 8);
    const rows = q.modules.map((row) => row.map((m) => (m ? '1' : '0')).join('')).join('\n');
    assert.equal(createHash('sha256').update(rows).digest('hex'), sha256, `mask ${mask}`);
  }
});

test('the SVG image draws exactly the encoder matrix, inside a white border', () => {
  const text = 'algorand://WMQHGXHHWQVUN2VIZQJ5OO2GSH5Q33CVABJUCLJHP4UHLTTMS2HE3W6FEM?amount=1000000&asset=31566704&note=fairground%3Aorder%3A1';
  const { size, modules } = encodeQr(text, { ecl: 'M' });
  const url = qrDataUrl(text);
  assert.ok(url.startsWith('data:image/svg+xml,'));
  const svg = decodeURIComponent(url.slice('data:image/svg+xml,'.length));
  assert.match(svg, new RegExp(`viewBox="0 0 ${size + 4} ${size + 4}"`));
  const drawn = Array.from({ length: size + 4 }, () => new Array<boolean>(size + 4).fill(false));
  for (const [, x, y, run] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(run); i++) drawn[Number(y)][Number(x) + i] = true;
  }
  for (let y = 0; y < size + 4; y++) for (let x = 0; x < size + 4; x++) {
    const inside = x >= 2 && y >= 2 && x < size + 2 && y < size + 2;
    assert.equal(drawn[y][x], inside && modules[y - 2][x - 2], `module ${x},${y}`);
  }
});

test('text too long for any QR code throws', () => {
  assert.throws(() => qrDataUrl('x'.repeat(3000)), /Too much data/);
});
