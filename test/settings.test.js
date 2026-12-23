// Exercise the packaged Homebridge settings helper through its actual IPC protocol.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { on, once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { startHub } = require('./fixtures/hub.js');

const dir = resolve(process.env.POWERVIEW_NATIVE || join(__dirname, `../out/${process.platform}-${process.arch}`));
const NAME = 'powerview-hub.local';
const READS = ['GET /api/shades', 'GET /api/scenes', 'GET /api/scenemembers', 'GET /api/rooms'];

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
  // Close the dialog the way Homebridge does.
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, 'exit');
    if (child.connected) child.disconnect();
    const again = setTimeout(() => child.kill('SIGTERM'), 60);
    await done;
    clearTimeout(again);
  };
  t.after(async () => {
    await close();
    hub.close();
    fs.rmSync(storage, { recursive: true, force: true });
  });
  const next = async wanted => {
    for await (const [message] of on(child, 'message', { signal: AbortSignal.timeout(10000) })) if (wanted(message)) return message;
  };
  await next(message => message.action === 'ready');
  const events = [];
  child.on('message', ({ action, payload }) => { if (action === 'stream') events.push([payload.event, payload.data]); });
  let requestId = 0;
  const request = async (path, body) => {
    const id = ++requestId;
    const reply = next(message => message.action === 'response' && message.payload.requestId === id);
    child.send({ action: 'request', requestId: id, path, body });
    const { payload } = await reply;
    assert.equal(payload.success, true, log);
    return payload.data;
  };
  const returned = async () => {
    const over = ([event, data]) => event === 'shades' && data.done === data.total;
    const end = Date.now() + 10000;
    while (!events.some(over)) {
      assert.ok(Date.now() < end, 'The shades never finished returning.');
      await delay(20);
    }
    return events.find(over)[1];
  };
  return { hub, open: host => request('/open', { host }), request, events, returned, close,
    configure: platforms => fs.writeFileSync(path('config.json'), JSON.stringify({ platforms })) };
}

const atDefault = port => ({ hosts: { [NAME]: port } });
const writes = hub => hub.calls.filter(call => !call.startsWith('GET '));
// Shades within 1% count as returned.
const near = (hub, id, wanted) => assert.ok(Math.abs(hub.position(id) - wanted) <= 1, `${id} is at ${hub.position(id)}%, not ${wanted}%`);
const names = hub => [...hub.scenes.values()].map(scene => scene.name);

test('the default hub name needs no address and only reads the hub', async t => {
  const { hub, open } = await session(t, { network: port => ({ hosts: { [NAME]: port } }) });
  const result = await open('');
  assert.equal(result.status, 'connected');
  assert.equal(result.host, '');
  assert.deepEqual(result.shades.at(-1), { id: 31, name: 'Studio', type: 2, position: 0 });
  assert.deepEqual(result.scenes[1], { id: 2, name: 'Office Open', targets: [11, 12].map(id => ({ id, axes: [{ kind: 1, raw: 65535 }] })) });
  assert.deepEqual(result.rooms, [{ id: 101, name: 'Office' }, { id: 102, name: 'Den' }]);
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

const office = [{ id: 11, open: 100 }, { id: 23, open: 60 }];

test('a new switch gets two exact scenes, and its shades go back to where they were', async t => {
  const { hub, open, request, events, returned } = await session(t, { network: atDefault });
  hub.place(11, 35);
  hub.place(23, 100);
  // Someone used the remote, so the hub is out of date.
  hub.known.set(11, 0);
  await open('');
  const before = names(hub);
  const result = await request('/save', { name: ' Work ', shades: office });
  assert.equal(result.status, 'connected');
  assert.deepEqual(hub.scenes.get(result.up), { name: 'Work Open', members: { 11: 65535, 23: 39321 } });
  assert.deepEqual(hub.scenes.get(result.down), { name: 'Work Close', members: { 11: 0, 23: 0 } });
  assert.deepEqual(names(hub), [...before, 'Work Close', 'Work Open']);
  assert.deepEqual(result.scenes.find(scene => scene.id === result.up).targets.map(target => target.id), [11, 23]);
  const steps = events.filter(([event]) => event === 'progress').map(([, data]) => data);
  assert.deepEqual(steps.map(step => step.done), [0, 1, 2, 3, 4, 5]);
  assert.ok(steps.every(step => step.total === 6 && step.label));
  assert.deepEqual(await returned(), { done: 2, total: 2, failed: [] });
  near(hub, 11, 35);
  near(hub, 23, 100);
  assert.ok(!hub.calls.some(call => call.includes('scenes?')), 'no scene may run');
});

test('editing changes only what differs and keeps the scene IDs', async t => {
  const { hub, open, request, returned } = await session(t, { network: atDefault });
  await open('');
  const { up, down } = await request('/save', { name: 'Work', shades: office });
  await returned();
  hub.calls.length = 0;
  assert.equal((await request('/save', { up, down, name: 'Work', shades: office })).status, 'connected');
  assert.deepEqual(writes(hub), []);
  assert.equal((await request('/save', { up, down, name: 'Desk', shades: office })).status, 'connected');
  assert.deepEqual(writes(hub), ['PUT /api/scenes/' + down, 'PUT /api/scenes/' + up]);
  hub.calls.length = 0;
  const result = await request('/save', { up, down, name: 'Desk', shades: [{ id: 11, open: 80 }, { id: 12, open: 100 }] });
  assert.deepEqual([result.up, result.down], [up, down]);
  assert.deepEqual(hub.scenes.get(up), { name: 'Desk Open', members: { 11: 52428, 12: 65535 } });
  assert.deepEqual(hub.scenes.get(down), { name: 'Desk Close', members: { 11: 0, 12: 0 } });
  assert.equal(writes(hub).filter(call => call === 'POST /api/scenemembers').length, 3);
});

test('scenes this screen did not make are never changed or deleted', async t => {
  const pair = { name: 'Office', openSceneId: 2, closeSceneId: 3, shadeIds: [11, 12] };
  const { hub, open, request, configure } = await session(t, { network: atDefault, platforms: [{ platform: 'PowerView', sceneSwitch: [pair] }] });
  const shades = [{ id: 11, open: 50 }, { id: 12, open: 50 }];
  const refused = async () => {
    await open('');
    assert.deepEqual(await request('/save', { up: 2, down: 3, name: 'Office', shades }), { status: 'changed' });
    assert.equal((await request('/delete', { up: 2, down: 3 })).status, 'connected');
    assert.deepEqual(writes(hub), []);
  };
  await refused();
  // A renamed scene belongs to the user, even if this screen once made it.
  configure([{ platform: 'PowerView', sceneSwitch: [{ ...pair, name: 'Old name', createdScenes: true }] }]);
  await refused();
  configure([{ platform: 'PowerView', sceneSwitch: [{ ...pair, createdScenes: true }] }]);
  await open('');
  assert.equal((await request('/delete', { up: 2, down: 3 })).status, 'connected');
  assert.deepEqual(writes(hub), ['DELETE /api/scenes/2', 'DELETE /api/scenes/3']);
});

test('names, shades and positions are checked before anything is written', async t => {
  const { hub, open, request } = await session(t, { network: atDefault });
  assert.deepEqual(await request('/save', { name: 'Work', shades: office }), { status: 'missing' });
  await open('');
  for (const body of [{}, { name: '', shades: office }, { name: 'a\nb', shades: office }, { name: 'x'.repeat(41), shades: office },
    { name: 'Work', shades: [office[0]] }, { name: 'Work', shades: [office[0], office[0]] }, { name: 'Work', shades: [office[0], { id: 99, open: 100 }] },
    { name: 'Work', shades: [office[0], { id: 12, open: 0 }] }, { name: 'Work', shades: [office[0], { id: 12, open: 50.5 }] }]) {
    assert.deepEqual(await request('/save', body), { status: 'input' }, JSON.stringify(body));
  }
  assert.deepEqual(await request('/save', { name: 'office', shades: office }), { status: 'duplicate' });
  hub.rooms = [];
  hub.override = (req, send) => req.url === '/api/shades' ? send({ shadeIds: [11, 23], shadeData: [11, 23].map(id => ({ id, name: 'QQ==', type: 1 })) }) : false;
  assert.deepEqual(await request('/save', { name: 'Work', shades: office }), { status: 'room' });
  assert.deepEqual(writes(hub), []);
});

test('a failed create leaves no scenes behind and still returns the shades', async t => {
  const { hub, open, request, returned } = await session(t, { network: atDefault });
  hub.place(11, 70);
  await open('');
  const before = names(hub);
  let saves = 0;
  hub.override = (req, send) => req.method === 'POST' && req.url === '/api/scenemembers' && ++saves === 4 ? send({}, 500) : false;
  assert.deepEqual(await request('/save', { name: 'Work', shades: office }), { status: 'write' });
  assert.deepEqual(names(hub), before);
  assert.deepEqual((await returned()).failed, []);
  near(hub, 11, 70);
  // The hub makes the scene but its reply is lost.
  hub.override = (req, send, body) => {
    if (req.method !== 'POST' || req.url !== '/api/scenes') return false;
    hub.scenes.set(900, { name: Buffer.from(body.scene.name, 'base64').toString(), members: {} });
    send('', 500);
  };
  assert.deepEqual(await request('/save', { name: 'Work', shades: office }), { status: 'write' });
  assert.deepEqual(names(hub), before);
  // Cleanup fails too, so say so.
  hub.override = (req, send) => req.method === 'DELETE' || req.url === '/api/scenemembers' && req.method === 'POST' ? send({}, 500) : false;
  assert.deepEqual(await request('/save', { name: 'Work', shades: office }), { status: 'leftover' });
});

test('an interrupted edit can be finished by saving again', async t => {
  const { hub, open, request } = await session(t, { network: atDefault });
  await open('');
  const { up, down } = await request('/save', { name: 'Work', shades: office });
  const edit = { up, down, name: 'Work', shades: [{ id: 11, open: 40 }, { id: 23, open: 40 }] };
  let saves = 0;
  hub.override = (req, send) => req.method === 'POST' && ++saves === 2 ? send({}, 500) : false;
  assert.deepEqual(await request('/save', edit), { status: 'partial' });
  hub.override = undefined;
  assert.equal((await request('/save', edit)).status, 'connected');
  assert.deepEqual(hub.scenes.get(up).members, { 11: 26214, 23: 26214 });
  // A half-finished rename is undone, or the switch would look like the user's own.
  let renames = 0;
  hub.override = (req, send) => req.method === 'PUT' && req.url.startsWith('/api/scenes/') && ++renames === 2 ? send({}, 500) : false;
  assert.deepEqual(await request('/save', { ...edit, name: 'Desk' }), { status: 'partial' });
  assert.deepEqual([hub.scenes.get(up).name, hub.scenes.get(down).name], ['Work Open', 'Work Close']);
});

test('saving again while shades are returning still brings them back to the first position', async t => {
  const { hub, open, request, events, returned } = await session(t, { network: atDefault });
  hub.place(11, 65);
  await open('');
  const { up, down } = await request('/save', { name: 'Work', shades: office });
  assert.ok(!events.some(([event, data]) => event === 'shades' && data.done));
  await request('/save', { up, down, name: 'Work', shades: [{ id: 11, open: 10 }, office[1]] });
  assert.deepEqual((await returned()).failed, []);
  near(hub, 11, 65);
});

test('a shade that will not return is named instead of retried forever', async t => {
  const { hub, open, request, returned } = await session(t, { network: atDefault });
  hub.place(11, 90);
  await open('');
  hub.override = (req) => {
    // It closes, then never lifts again.
    if (req.method === 'PUT' && req.url === '/api/shades/11') hub.motors.get(11).stuck = true;
    return false;
  };
  await request('/save', { name: 'Work', shades: [{ id: 11, open: 20 }, { id: 23, open: 20 }] });
  assert.deepEqual(await returned(), { done: 2, total: 2, failed: [11] });
  assert.equal(writes(hub).filter(call => call === 'PUT /api/shades/11').length, 2);
});

test('closing the dialog removes a switch that was never saved and finishes returning shades', async t => {
  const { hub, open, request, close, configure } = await session(t, { network: atDefault });
  hub.place(11, 55);
  await open('');
  const before = names(hub);
  const kept = await request('/save', { name: 'Kept', shades: office });
  await request('/save', { name: 'Lost', shades: office });
  configure([{ platform: 'PowerView', sceneSwitch: [{ name: 'Kept', openSceneId: kept.up, closeSceneId: kept.down, shadeIds: [11, 23], createdScenes: true }] }]);
  await close();
  assert.deepEqual(names(hub), [...before, 'Kept Close', 'Kept Open']);
  near(hub, 11, 55);
});
