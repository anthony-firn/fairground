import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool';
import WebSocket from 'ws';
import { linkedRelays, RelayHealth } from '../src/relayhealth.ts';
import { startDevRelay } from '../tools/dev-relay.ts';

const configured = ['wss://relay.damus.io', 'wss://nos.lol'];

test('a relay that refuses rests, doubling from one minute to thirty, and comes back on success', () => {
  let now = 0;
  const health = new RelayHealth(() => now);
  assert.equal(health.allow('wss://relay.damus.io', configured), true);
  health.failed('wss://relay.damus.io/');
  assert.equal(health.allow('wss://relay.damus.io', configured), false, 'skipped while another relay is up');
  assert.equal(health.allow('wss://nos.lol', configured), true);
  now = 60_000;
  assert.equal(health.allow('wss://relay.damus.io', configured), true, 'tried again after a minute');
  health.failed('wss://relay.damus.io');
  assert.equal(health.resting('wss://relay.damus.io')!.until, 60_000 + 120_000);
  for (let i = 0; i < 10; i++) health.failed('wss://relay.damus.io');
  assert.equal(health.resting('wss://relay.damus.io')!.until - now, 30 * 60_000, 'never rests longer than 30 minutes');
  health.succeeded('wss://relay.damus.io');
  assert.equal(health.resting('wss://relay.damus.io'), undefined);
});

test('when every relay is resting, all are still tried', () => {
  const health = new RelayHealth(() => 0);
  for (const r of configured) health.failed(r);
  assert.equal(health.allow('wss://relay.damus.io', configured), true);
  assert.equal(health.allow('wss://nos.lol', configured), true);
});

test('a relay answering 503 costs one handshake; reads and posts continue through the other relay', async () => {
  useWebSocketImplementation(WebSocket);
  let refused = 0;
  const down = createServer((_req, res) => { refused++; res.writeHead(503).end(); });
  down.on('upgrade', (_req, socket) => { refused++; socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise<void>((resolve) => down.listen(0, '127.0.0.1', resolve));
  const relay = await startDevRelay(7796, { host: '127.0.0.1' });
  const urls = [`ws://127.0.0.1:${(down.address() as AddressInfo).port}`, relay.url];
  const health = new RelayHealth();
  // Wired exactly as app/src/lib/net.ts wires the app's pool.
  const pool = new SimplePool();
  pool.onRelayConnectionFailure = (url) => health.failed(url);
  pool.onRelayConnectionSuccess = (url) => health.succeeded(url);
  pool.allowConnectingToRelay = (url) => health.allow(url, urls);
  try {
    const { finalizeEvent, generateSecretKey } = await import('nostr-tools/pure');
    const ev = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'still here' }, generateSecretKey());
    const results = await Promise.allSettled(pool.publish(urls, ev));
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled']);
    for (let i = 0; i < 5; i++) {
      const events = await pool.querySync(urls, { kinds: [1] }, { maxWait: 1500 });
      assert.ok(events.some((e) => e.id === ev.id));
    }
    assert.equal(refused, 1, 'the refusing relay was not retried on every query');
    assert.ok(health.resting(urls[0]));
  } finally {
    pool.destroy();
    await relay.close();
    await new Promise((resolve) => down.close(resolve));
  }
});

test('a ?relay= link moves a release build only to relays on this machine', () => {
  const search = '?relay=wss://attacker.example&relay=ws://localhost:7791&relay=ws://127.0.0.1:7792&relay=nonsense';
  assert.deepEqual(linkedRelays(search, false), ['ws://localhost:7791', 'ws://127.0.0.1:7792']);
  assert.deepEqual(linkedRelays(search, true), ['wss://attacker.example', 'ws://localhost:7791', 'ws://127.0.0.1:7792']);
  assert.deepEqual(linkedRelays('', false), []);
});
