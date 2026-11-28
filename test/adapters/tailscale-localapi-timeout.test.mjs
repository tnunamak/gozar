import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getServeConfig, setTransportEffectsForTest } from '../../adapters/providers/_shared/tailscale-localapi.mjs';

test('native LocalAPI timeout tells the host to retry rather than start the daemon', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gz-ts-'));
  const socketPath = join(dir, 'localapi.sock');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const listening = once(server, 'listening');
  server.listen(socketPath);
  await listening;
  const originalSocket = process.env.GOZAR_TAILSCALED_SOCKET;
  process.env.GOZAR_TAILSCALED_SOCKET = socketPath;
  const restore = setTransportEffectsForTest({ platform: () => 'linux' });
  t.after(() => {
    restore();
    if (originalSocket === undefined) delete process.env.GOZAR_TAILSCALED_SOCKET;
    else process.env.GOZAR_TAILSCALED_SOCKET = originalSocket;
  });

  let mode;
  const destroy = t.mock.fn();
  const request = t.mock.method(http, 'request', options => {
    assert.equal(options.socketPath, socketPath);
    assert.equal(options.timeout, 10000);
    const emitter = new EventEmitter();
    emitter.destroy = error => {
      destroy();
      emitter.emit('error', error ?? Object.assign(new Error('fixture destroy'), { code: 'ECONNRESET' }));
    };
    emitter.end = () => queueMicrotask(() => {
      if (mode === 'timeout') emitter.emit('timeout');
      else emitter.emit('error', Object.assign(new Error('fixture request error'), { code: mode }));
    });
    return emitter;
  });
  mode = 'ECONNREFUSED';
  await assert.rejects(getServeConfig(), {
    code: 'provider_unavailable', provider: 'tailscale', nextAction: 'start tailscaled', refused: true,
  });
  mode = 'EACCES';
  await assert.rejects(getServeConfig(), {
    code: 'provider_denied', provider: 'tailscale', nextAction: 'sudo tailscale set --operator=$USER',
  });
  mode = 'timeout';
  await assert.rejects(getServeConfig(), {
    code: 'provider_unavailable', provider: 'tailscale', nextAction: 'retry', message: /timed out/i,
  });
  assert.equal(request.mock.callCount(), 3);
  assert.equal(destroy.mock.callCount(), 1);
});
