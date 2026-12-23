// Exercise the packaged Homebridge settings helper through its actual IPC protocol.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { startHub } = require('./fixtures/hub.js');

const dir = resolve(process.env.POWERVIEW_NATIVE || join(__dirname, `../out/${process.platform}-${process.arch}`));
const NAME = 'powerview-hub.local';
const READS = ['GET /api/shades', 'GET /api/scenes', 'GET /api/scenemembers'];

async function session(t, { network = () => ({}), platforms = [], file } = {}) {
  const hub = await startHub();
  const storage = fs.mkdtempSync(join(tmpdir(), 'powerview-settings-'));
  const path = name => join(storage, name);
  fs.writeFileSync(path('network.json'), JSON.stringify(network(hub.port)));
  fs.writeFileSync(path('config.json'), JSON.stringify({ platforms }));
  if (file) fs.writeFileSync(path('powerview-scene-switch.json'), file);
  const child = fork(join(dir, 'homebridge-ui/server.js'), [], { cwd: storage, silent: true,
    execArgv: ['--require', join(__dirname, 'fixtures/network.js')],
    env: { HOMEBRIDGE_STORAGE_PATH: storage, HOMEBRIDGE_CONFIG_PATH: path('config.json'), TEST_NETWORK: path('network.json') } });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  t.after(async () => {
    const done = once(child, 'exit');
    child.disconnect();
    await done;
    hub.close();
    fs.rmSync(storage, { recursive: true, force: true });
  });
  const next = async () => (await once(child, 'message', { signal: AbortSignal.timeout(10000) }))[0];
  assert.equal((await next()).action, 'ready');
  let requestId = 0;
  const open = async host => {
    const reply = next();
    child.send({ action: 'request', requestId: ++requestId, path: '/open', body: { host } });
    const { action, payload } = await reply;
    assert.deepEqual([action, payload.requestId, payload.success], ['response', requestId, true], log);
    return payload.data;
  };
  return { hub, open };
}

test('the default hub name needs no address and only reads the hub', async t => {
  const { hub, open } = await session(t, { network: port => ({ hosts: { [NAME]: port } }) });
  const result = await open('');
  assert.equal(result.status, 'connected');
  assert.equal(result.host, '');
  assert.deepEqual(result.shades.at(-1), { id: 31, name: 'Studio', type: 2 });
  assert.deepEqual(result.scenes[1], { id: 2, name: 'Office Open', targets: [11, 12].map(id => ({ id, axes: [{ kind: 1, raw: 65535 }] })) });
  assert.deepEqual(hub.calls, READS);
  assert.match(result.bridge.username, /^0E(:[0-9A-F]{2}){5}$/);
  assert.deepEqual((await open('')).bridge, result.bridge);
});

test('network discovery skips other devices and returns the address to save', async t => {
  const { open } = await session(t, { network: port => ({ browse: ['192.0.2.9', '192.0.2.10'], hosts: { '192.0.2.10': port } }) });
  const result = await open('');
  assert.equal(result.status, 'connected');
  assert.equal(result.host, '192.0.2.10');
});

test('a typed address is checked before use, and a failed search asks for one', async t => {
  const { hub, open } = await session(t);
  assert.deepEqual(await open(''), { status: 'missing' });
  for (const host of ['user@host', '192.0.2.1/api', 'a b', 'host?sceneId=1', 'host#x']) assert.deepEqual(await open(host), { status: 'address' });
  assert.deepEqual(await open('192.0.2.1'), { status: 'unreachable' });
  assert.equal(hub.calls.length, 0);
  const result = await open(' http://127.0.0.1:' + hub.port + '/ ');
  assert.equal(result.host, '127.0.0.1:' + hub.port);
  assert.deepEqual(hub.calls, READS);
});

test('devices that are not a Gen 2 hub are reported without crashing or following redirects', async t => {
  const { hub, open } = await session(t);
  const host = '127.0.0.1:' + hub.port;
  for (const [body, status] of [['<html>', 200], [{}, 200], [{}, 404], [{ shadeIds: [1], shadeData: [{ id: 1 }] }, 200]]) {
    hub.override = (_, send) => send(body, status);
    assert.deepEqual(await open(host), { status: 'unsupported' });
  }
  hub.calls.length = 0;
  hub.override = (_, send) => send('', 302, { location: '/api/scenes?sceneId=2' });
  assert.deepEqual(await open(host), { status: 'unreachable' });
  assert.deepEqual(hub.calls, ['GET /api/shades']);
  hub.override = undefined;
  assert.equal((await open(host)).status, 'connected');
});

test('existing settings keep their bridge, and duplicates or damaged files stop setup', async t => {
  const network = port => ({ hosts: { [NAME]: port } });
  const pair = { name: 'Office', openSceneId: 2, closeSceneId: 3, shadeIds: [11, 12] };
  const one = await session(t, { network, platforms: [{ platform: 'PowerView' }], file: JSON.stringify(pair) });
  const result = await one.open('');
  assert.equal(result.bridge, undefined);
  assert.deepEqual(result.file, pair);
  const two = await session(t, { network, platforms: [{ platform: 'PowerView' }, { platform: 'homebridge-powerview-gen2.PowerView' }] });
  assert.deepEqual(await two.open(''), { status: 'multiple' });
  const bad = await session(t, { network, file: '{' });
  assert.deepEqual(await bad.open(''), { status: 'storage' });
});
