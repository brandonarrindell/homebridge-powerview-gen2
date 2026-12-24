'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { HomebridgeAPI } = require('../node_modules/homebridge/dist/api.js');
const native = require(process.env.POWERVIEW_NATIVE || `../out/${process.platform}-${process.arch}`);
const { PowerViewHub, mergeWrites } = native;
const positions = data => native.protocol('positions', data);

const base64 = name => Buffer.from(name).toString('base64');
const pos = n => ({ posKind1: 1, position1: n });
const ids = [11, 22, 33, 44, 55];
const sceneUrl = '/api/scenes?sceneId=';
const list = (kind, rows) => ({
  [kind + 'Ids']: rows.map(row => row.id), [kind + 'Data']: rows,
});

const pairing = { name: 'Test Blinds', openSceneId: 2, closeSceneId: 1, shadeIds: ids };

async function setup(t, sceneSwitch = null, options = {}) {
  const api = new HomebridgeAPI();
  let Platform;
  api.on('registerPlatform', (_, constructor) => { Platform = constructor; });
  native(api);
  const mock = {
    rows: [...ids, 66].map(id => ({ id, type: 1, name: base64('Blind ' + id), positions: pos(65535) })),
    scenes: [{ id: 1, name: base64('Close Blinds') }, { id: 2, name: base64('Open Blinds') }],
    members: [1, 2].flatMap(sceneId => ids.map(shadeId => ({
      sceneId, shadeId, id: 100 * sceneId + shadeId,
      positions: pos(sceneId === 1 ? 0 : shadeId === 11 ? 50000 : 65535),
    }))),
    calls: [], logs: [], sockets: [],
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = req.url;
    const data = body ? JSON.parse(body) : null;
    mock.calls.push({ url, method: req.method, data });
    mock.sockets.push(req.socket);
    const send = (response, status = 200) => {
      res.writeHead(status);
      res.end(typeof response === 'string' ? response : JSON.stringify(response));
    };
    if (mock.override && await mock.override(url, send, data, req, res)) return;
    if (url === '/api/shades') return send(list('shade', mock.rows));
    if (url === '/api/scenes') return send(list('scene', mock.scenes));
    if (url === '/api/scenemembers') return send(list('sceneMember', mock.members));
    if (url.startsWith(sceneUrl)) return send({ scene: { shadeIds: ids.toReversed() } });
    const id = Number(url.match(/shades\/(\d+)/)?.[1]);
    if (req.method === 'PUT') return send({ shade: { id, ...data.shade } });
    if (url.endsWith('?refresh=true')) return send({ shade: { id, positions: pos(0), timedOut: false } });
    send({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const log = (...args) => mock.logs.push(args);
  log.warn = log;
  const config = { host: '127.0.0.1:' + server.address().port, sceneSwitch, ...options };
  const p = new Platform(log, config, api);
  // Start with fresh member readings so tests can trigger the next RF sweep explicitly.
  if (p.pair) {
    await p.readShades();
    for (const shade of p.shades.values()) shade.lastRefresh = Date.now();
  }
  p.hub.radioGapMs = 1;
  p.retryMs = 10;
  p.settleMs = 10;
  t.after(() => { api.emit('shutdown'); server.closeAllConnections(); server.close(); });
  await p.start();
  const connection = {};
  const axis = id => p.shades.get(id).axes.get(1);
  const button = id => p.switches.get(id).getService(p.S.Switch).getCharacteristic(p.C.On);
  const move = (id, value, origin = connection) => axis(id).write.handleSetRequest(value, origin);
  const group = (value = 0, members = ids) => Promise.all(members.map(id => move(id, value)));
  const commands = () => mock.calls.filter(c => c.method === 'PUT' || c.url.startsWith(sceneUrl));
  return { api, p, mock, axis, button, move, group, commands, connection };
}

test('Homebridge restores shade identifiers and separate switch bindings without moving anything', async t => {
  const { api, p, mock, commands, button, axis } = await setup(t);
  assert.equal(p.shades.size, 6);
  assert.equal(p.switches.size, 2);
  const shade = p.shades.get(11).accessory;
  assert.equal(shade.UUID, api.hap.uuid.generate('11'));
  assert.equal(shade.getServiceById(p.S.WindowCovering, 'bottom'), axis(11).service);
  for (const acc of [shade, p.switches.get(1)]) {
    const cached = api.platformAccessory.deserialize(api.platformAccessory.serialize(acc));
    p.configureAccessory(cached);
  }
  await p.readShades();
  await p.discoverScenes();
  assert.equal(mock.calls.length, 6);
  await Promise.all(ids.map(id => axis(id).read.handleGetRequest({})));
  assert.equal(mock.calls.length, 6);
  assert.equal(await button(1).handleGetRequest({}), false);
  await button(1).handleSetRequest(false, {});
  assert.equal(commands().length, 0);
  await button(1).handleSetRequest(true, {});
  assert.equal(commands().length, 1);
  await wait(300);
  assert.equal(button(1).value, false);
});

test('five simultaneous close writes produce exactly one scene, then independent RF readbacks', async t => {
  const { p, mock, commands, axis, group } = await setup(t);
  p.verifyMs = 100;
  const start = Date.now();
  await group();
  assert.ok(Date.now() - start < 1000);
  assert.deepEqual(commands(), [{ method: 'GET', url: sceneUrl + 1, data: null }]);
  assert.equal(axis(11).write.value, 0);
  assert.equal(axis(11).read.value, 100);
  assert.equal(axis(11).service.getCharacteristic(p.C.PositionState).value, p.C.PositionState.DECREASING);
  await p.readShades();
  assert.equal(axis(11).write.value, 0);
  assert.equal(axis(66).write.value, 100);
  await wait(250);
  assert.equal(mock.calls.filter(c => c.url.includes('refresh=true')).length, 5);
  for (const id of ids) {
    assert.equal(axis(id).read.value, 0);
    assert.equal(axis(id).service.getCharacteristic(p.C.PositionState).value, p.C.PositionState.STOPPED);
  }
});

test('switch verifies new membership, handles flat ack, mixed target and real mismatch', async t => {
  const { p, mock, commands, button, axis } = await setup(t);
  p.verifyMs = 40;
  mock.override = (url, send) => {
    if (url !== sceneUrl + 2) return false;
    send({ shadeIds: ids });
    return true;
  };
  await Promise.all([button(2).handleSetRequest(true, {}), button(2).handleSetRequest(true, {})]);
  assert.equal(commands().length, 1);
  assert.equal(axis(11).write.value, 76);
  assert.equal(axis(22).write.value, 100);
  await wait(160);
  assert.equal(axis(11).write.value, 0);
  assert.equal(axis(11).read.value, 0);
  assert.ok(mock.logs.some(([message]) => message.includes('did not reach')));
  mock.members[0].shadeId = 66;
  await assert.rejects(button(1).handleSetRequest(true, {}), code => code === -70402);
  assert.equal(commands().length, 1);
});

test('partial group, other client, all-100 open, and individual sliders stay individual', async t => {
  const { mock, commands, move, group } = await setup(t);
  await Promise.all([group(0, ids.slice(1)), move(11, 0, {})]);
  await group(100);
  await move(22, 47);
  // Eleven presses. The six that redirect a moving blind are sent twice.
  await until(() => commands().length === 17);
  await wait(50);
  assert.equal(commands().length, 17);
  assert.ok(commands().every(c => c.method === 'PUT'));
  const count = raw => raws(commands()).filter(value => value === raw).length;
  assert.deepEqual([0, 65535, 30801].map(count), [5, 10, 2]);
  assert.deepEqual(commands().at(-1).data, { shade: { positions: pos(30801) } });
  mock.calls = [];
  await group(0, ids.slice(1));
  await until(() => commands().length === 8);
  assert.ok(commands().every(c => c.method === 'PUT'));
});

test('scene refusals, bad JSON, partial IDs and duplicate IDs fail every writer without a retry', async t => {
  const { mock, commands, move, axis } = await setup(t);
  let count = 0;
  for (const [body, status] of [[{}, 503], ['{'], [{ shadeIds: ids.slice(1) }],
    [{ scene: { shadeIds: [11, 11, 33, 44, 55] } }], [{ timedOut: true, shadeIds: ids }]]) {
    mock.override = (url, send) => {
      if (!url.startsWith(sceneUrl)) return false;
      send(body, status);
      return true;
    };
    const result = await Promise.allSettled(ids.map(id => move(id, 0)));
    assert.ok(result.every(r => r.status === 'rejected' && r.reason === -70402));
    assert.equal(commands().length, ++count);
    assert.equal(axis(11).read.value, 100);
    assert.equal(axis(11).write.value, 100);
  }
});

test('malformed discovery keeps cached accessories and blocks unsafe movement', async t => {
  const { p, mock, commands, group } = await setup(t);
  mock.override = (url, send) => {
    if (url === '/api/scenemembers') send({ sceneMemberIds: [1], sceneMemberData: [] });
    else if (url === '/api/shades') send(list('shade', []));
    else return false;
    return true;
  };
  await p.discoverScenes();
  await p.readShades();
  assert.equal(p.switches.size, 2);
  assert.equal(p.shades.size, 6);
  await assert.rejects(group(), code => code === -70402);
  assert.equal(commands().length, 0);
});

test('individual timeout and invalid RF positions never masquerade as closed', async t => {
  const { p, mock, move, axis } = await setup(t);
  p.verifyMs = 20;
  mock.override = (url, send) => {
    if (!url.startsWith('/api/shades/')) return false;
    send({ shade: { id: 11, timedOut: true, positions: pos(0) } });
    return true;
  };
  await assert.rejects(move(11, 0), code => code === -70402);
  await wait(100);
  await p.readShades();
  await assert.rejects(axis(11).read.handleGetRequest({}), code => code === -70402);
  assert.equal(axis(11).read.value, 100);
  for (const raw of [undefined, {}, pos(null), pos(NaN), pos(-1), pos(65536)]) {
    assert.throws(() => positions(raw));
  }
});

test('deadline includes queue wait and stalled HTTP, expired work never transmits and queue recovers', async t => {
  const { mock, p, commands } = await setup(t);
  const hub = new PowerViewHub(p.hub.base.host);
  mock.override = url => url === '/api/block';
  const stalled = hub.run(d => hub.request('block', d), Date.now() + 150);
  const expired = hub.run(d => hub.activate(p.scenes.get(1), d), Date.now() + 50, true);
  const results = await Promise.allSettled([stalled, expired]);
  assert.ok(results.every(r => r.reason.code === 'ETIMEDOUT'));
  assert.equal((await hub.run(d => hub.shades(d), Date.now() + 500)).length, 6);
  assert.equal(commands().length, 0);
});

test('combined top and bottom rails and tilt controls retain independent semantics', async t => {
  const { p, mock, commands } = await setup(t);
  mock.rows[0].type = 8;
  mock.rows[0].positions = { ...pos(65535), posKind2: 2, position2: 32768 };
  mock.rows[1].type = 16;
  mock.rows[1].positions = { posKind1: 3, position1: 65535 };
  mock.rows[2].type = 18;
  mock.rows[2].positions = { posKind1: 3, position1: 32767 };
  await p.readShades();
  assert.equal(p.shades.get(11).axes.get(2).read.value, 50);
  assert.equal(p.shades.get(22).axes.get(3).read.value, -90);
  assert.equal(p.shades.get(33).axes.get(3).read.value, 90);
  const client = {};
  await Promise.all([1, 2].map(k => p.shades.get(11).axes.get(k).write.handleSetRequest(30, client)));
  assert.deepEqual(commands()[0].data.shade.positions, { ...pos(19661), posKind2: 2, position2: 19661 });
  const tilt = { id: 1, kind: 3, value: 90, raw: 32767 };
  const close = { id: 1, kind: 1, value: 0, raw: 0 };
  assert.deepEqual([...mergeWrites([tilt, close]).get(1)], [[3, 32767]]);
});

test('one dropped RF reply keeps the last confirmed position, then recovers without another move', async t => {
  const { p, mock, axis, commands, move } = await setup(t);
  p.verifyMs = 10;
  p.retryMs = 100;
  let count = 0;
  mock.override = (url, send) => {
    if (!url.includes('refresh=true') || ++count > 1) return false;
    send({ shade: { id: 11, timedOut: true, positions: pos(0) } });
    return true;
  };
  await move(11, 0);
  await wait(60);
  assert.equal(count, 1);
  assert.equal(coveringHealth(p, axis(11)).fault.value, 0);
  assert.equal(await axis(11).read.handleGetRequest({}), 100);
  assert.equal(axis(11).write.value, 0);
  await wait(140);
  assert.equal(count, 2);
  assert.equal(commands().length, 1);
  assert.equal(await axis(11).read.handleGetRequest({}), 0);
});

test('a newer command supersedes an older failed-read retry', async t => {
  const { p, mock, commands, axis, move } = await setup(t);
  p.verifyMs = 10;
  p.retryMs = 300;
  let count = 0;
  mock.override = (url, send) => {
    if (!url.includes('refresh=true')) return false;
    send({ shade: { id: 11, timedOut: ++count === 1, positions: pos(65535) } });
    return true;
  };
  await move(11, 0);
  await wait(50);
  await move(11, 100);
  await wait(400);
  assert.equal(count, 2);
  assert.deepEqual(raws(commands()), [0, 65535, 65535]);
  assert.equal(axis(11).write.value, 100);
  assert.equal(axis(11).read.value, 100);
});

test('one persistent switch dispatches Off and On to one native scene each, repeated only to reverse', async t => {
  const { p, commands, axis } = await setup(t, pairing);
  const on = p.pair.on;
  assert.equal(p.switches.size, 0);
  assert.equal(await on.handleGetRequest({}), true);
  await Promise.all([on.handleSetRequest(false, {}), on.handleSetRequest(false, {})]);
  assert.equal(await on.handleGetRequest({}), false);
  assert.equal(axis(11).write.value, 0);
  await p.readShades();
  assert.equal(await on.handleGetRequest({}), false);
  await on.handleSetRequest(true, {});
  await wait(280);
  assert.equal(on.value, true);
  assert.equal(axis(11).write.value, 76);
  for (const n of ids.slice(1)) assert.equal(axis(n).write.value, 100);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 1, sceneUrl + 2, sceneUrl + 2]);
});

test('individual and external changes publish any-open, all-closed, and ignore other rooms', async t => {
  const { p, mock, move, commands } = await setup(t, pairing);
  const on = p.pair.on;
  for (const row of mock.rows.slice(0, 5)) row.positions = pos(0);
  await p.readShades();
  assert.equal(on.value, false);
  mock.rows[2].positions = pos(650);
  await p.readShades();
  assert.equal(on.value, true);
  assert.equal(commands().length, 0);
  await move(33, 0);
  assert.equal(on.value, false);
  await move(55, 12);
  assert.equal(on.value, true);
  assert.deepEqual(commands().map(c => c.url), ['/api/shades/33', '/api/shades/55']);
});

test('unknown, stale and missing member readings never cause a false all-closed report', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const on = p.pair.on;
  for (const row of mock.rows) row.positions = pos(0);
  await p.readShades();
  p.shades.get(11).lastRead -= 92000;
  const offline = code => code === -70402;
  await assert.rejects(on.handleGetRequest({}), offline);
  mock.rows[0].positions = {};
  await p.readShades();
  await assert.rejects(on.handleGetRequest({}), offline);
  mock.rows[1].positions = pos(50000);
  await p.readShades();
  assert.equal(await on.handleGetRequest({}), true);
  mock.rows.shift();
  await p.readShades();
  await assert.rejects(on.handleGetRequest({}), offline);
  await assert.rejects(on.handleSetRequest(false, {}), offline);
  assert.equal(commands().length, 0);
});

test('direct checks detect a hand-held remote change with no write or blocking HomeKit read', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const on = p.pair.on;
  mock.override = (url, send) => {
    if (!url.includes('refresh=true')) return false;
    const id = Number(url.match(/shades\/(\d+)/)[1]);
    send({ shade: { id, positions: pos(0), timedOut: false } });
    return true;
  };
  for (const s of p.shades.values()) s.lastRefresh -= 6 * 60000;
  assert.equal(await on.handleGetRequest({}), true);
  await on.handleGetRequest({});
  await wait(140);
  assert.equal(on.value, false);
  assert.equal(await on.handleGetRequest({}), false);
  assert.equal(mock.calls.filter(c => c.url.includes('refresh=true')).length, 5);
  assert.equal(commands().length, 0);
});

test('changed pairing or direction blocks activation even when only the opposite scene was edited', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const on = p.pair.on;
  mock.members[0].shadeId = 66;
  await assert.rejects(on.handleSetRequest(true, {}), code => code === -70402);
  mock.members[0].shadeId = 11;
  mock.members[0].positions = pos(65535);
  await p.discoverScenes();
  await assert.rejects(on.handleSetRequest(false, {}), code => code === -70402);
  assert.equal(commands().length, 0);
  assert.equal(p.switches.size, 0);
});

test('ambiguous scene reply is an error, and a missed close corrects the switch to On', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const on = p.pair.on;
  p.verifyMs = 30;
  mock.override = (url, send) => {
    if (!url.includes('refresh=true')) return false;
    const id = Number(url.match(/shades\/(\d+)/)[1]);
    send({ shade: { id, positions: pos(id === 55 ? 32000 : 0), timedOut: false } });
    return true;
  };
  await on.handleSetRequest(false, {});
  await wait(150);
  assert.equal(on.value, true);
  mock.override = (url, send) => {
    if (!url.startsWith(sceneUrl)) return false;
    send({ shadeIds: [11] });
    return true;
  };
  await assert.rejects(on.handleSetRequest(false, {}), code => code === -70402);
  await assert.rejects(on.handleGetRequest({}), code => code === -70402);
  assert.equal(commands().length, 2);
});

test('migration replaces only the paired buttons, keeps All Down and restores the switch on restart', async t => {
  const { p, api, mock, commands, button } = await setup(t);
  mock.scenes.push({ id: 3, name: base64('All Down') });
  mock.members.push({ id: 999, sceneId: 3, shadeId: 66, positions: pos(0) });
  await p.discoverScenes();
  assert.equal(await button(3).handleGetRequest({}), false);
  const other = p.switches.get(3).UUID;
  const retired = [];
  api.on('unregisterPlatformAccessories', list => retired.push(...list.map(a => a.context.sceneId)));
  const cached = [...p.switches.values(), ...[...p.shades.values()].map(s => s.accessory)];
  const restart = async accessories => {
    const platform = new p.constructor(p.log, { ...p.config, sceneSwitch: pairing }, api);
    for (const acc of accessories) {
      platform.configureAccessory(api.platformAccessory.deserialize(api.platformAccessory.serialize(acc)));
    }
    await platform.start();
    return platform;
  };
  const migrated = await restart(cached);
  assert.deepEqual(retired.sort(), [1, 2]);
  assert.equal(migrated.switches.size, 1);
  assert.equal(migrated.switches.get(3).UUID, other);
  assert.equal(migrated.pair.accessory.displayName, pairing.name);
  const restored = await restart([migrated.pair.accessory, ...migrated.switches.values(),
    ...[...migrated.shades.values()].map(s => s.accessory)]);
  assert.equal(restored.pair.accessory.UUID, migrated.pair.accessory.UUID);
  assert.equal(restored.switches.size, 1);
  assert.equal(restored.shades.size, 6);
  assert.equal(commands().length, 0);
});

test('three failed radio replies clear a pending close instead of indefinitely reporting Off', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  p.verifyMs = 10;
  mock.override = (url, send) => {
    if (url !== '/api/shades/55?refresh=true') return false;
    send({ shade: { id: 55, positions: pos(0), timedOut: true } });
    return true;
  };
  await p.pair.on.handleSetRequest(false, {});
  await wait(150);
  await assert.rejects(p.pair.on.handleGetRequest({}), code => code === -70402);
  assert.equal(commands().length, 1);
});

test('stale or invalid pairing never retires working buttons prematurely', async t => {
  const { p, api, mock, commands } = await setup(t);
  const platform = new p.constructor(p.log, { ...p.config, sceneSwitch: pairing }, api);
  for (const acc of p.switches.values()) {
    platform.configureAccessory(api.platformAccessory.deserialize(api.platformAccessory.serialize(acc)));
  }
  mock.members[0].shadeId = 66;
  await platform.start();
  assert.equal(platform.switches.size, 2);
  assert.equal(platform.pair.accessory, undefined);
  assert.equal(commands().length, 0);
});

async function until(check, limit = 2000) {
  const deadline = Date.now() + limit;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Expected mock hub activity did not occur');
    await wait(5);
  }
}

test('multiple pairs with overlapping members operate independently and validate the correct room', async t => {
  const another = { name: 'Another Room', openSceneId: 4, closeSceneId: 3, shadeIds: [55, 66] };
  const { p, mock, commands } = await setup(t, [pairing, another], { radioRefreshMinutes: 0 });
  const [first, second] = p.pairs.values();
  assert.equal(first.on.value, true);
  assert.equal(second.accessory, undefined);
  for (const sceneId of [3, 4]) {
    mock.scenes.push({ id: sceneId, name: base64('Room ' + sceneId) });
    for (const shadeId of another.shadeIds) {
      mock.members.push({ id: sceneId * 100 + shadeId, sceneId, shadeId, positions: pos(sceneId === 3 ? 0 : 65535) });
    }
  }
  mock.override = (url, send) => {
    if (![sceneUrl + 3, sceneUrl + 4].includes(url)) return false;
    send({ shadeIds: another.shadeIds });
    return true;
  };
  await p.discoverScenes();
  assert.notEqual(first.accessory.UUID, second.accessory.UUID);
  assert.equal(p.switches.size, 0);
  await second.on.handleSetRequest(false, {});
  assert.equal(second.on.value, false);
  assert.equal(first.on.value, true);
  mock.members.at(-1).positions = pos(0);
  await assert.rejects(second.on.handleSetRequest(true, {}), code => code === -70402);
  await first.on.handleSetRequest(false, {});
  assert.equal(first.on.value, false);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 3, sceneUrl + 1]);
});

test('conflicting presets cannot retire cached scene buttons or send commands', async t => {
  const { p, api, commands } = await setup(t);
  const platform = new p.constructor(p.log, {
    ...p.config, sceneSwitch: [pairing, { ...pairing, name: 'Another', closeSceneId: 9 }],
  }, api);
  for (const accessory of p.switches.values()) {
    platform.configureAccessory(api.platformAccessory.deserialize(api.platformAccessory.serialize(accessory)));
  }
  await platform.start();
  assert.equal(platform.invalidPair, true);
  assert.equal(platform.pairs.size, 0);
  assert.equal(platform.switches.size, 2);
  assert.equal(commands().length, 0);
});

test('quiet mode skips scheduled and switch-read radio traffic but still verifies every movement', async t => {
  const { p, mock, commands } = await setup(t, pairing, { radioRefreshMinutes: 0 });
  const radioCalls = () => mock.calls.filter(c => c.url.endsWith('?refresh=true'));
  for (const shade of p.shades.values()) shade.lastRefresh = 0;
  p.pair.refreshIfDue();
  await p.pair.on.handleGetRequest({});
  await p.discoverScenes();
  assert.ok([...p.shades.values()].every(s => !s.pending));
  assert.equal(radioCalls().length, 0);
  p.verifyMs = 5;
  await p.pair.on.handleSetRequest(false, {});
  await until(() => ids.every(id => !p.shades.get(id).pending));
  assert.equal(commands().length, 1);
  assert.equal(radioCalls().length, 5);
  assert.equal(p.pair.on.value, false);
});

test('overdue radio checks respect a custom interval and coalesce concurrent reads', async t => {
  const { p, mock } = await setup(t, pairing, { radioRefreshMinutes: 30 });
  for (const s of p.shades.values()) s.lastRefresh -= 20 * 60000;
  p.pair.refreshIfDue();
  assert.ok([...p.shades.values()].every(s => !s.pending));
  const s = p.shades.get(11);
  s.lastRefresh -= 11 * 60000;
  p.pair.refreshIfDue();
  p.pair.refreshIfDue();
  await until(() => !s.pending);
  assert.equal(mock.calls.filter(c => c.url.endsWith('?refresh=true')).length, 1);
});

test('a missing motor becomes unavailable and recovers with its accessory identity intact', async t => {
  const { p, mock, move, axis, commands, button } = await setup(t);
  const original = p.shades.get(11).accessory;
  const absent = mock.rows.shift();
  await p.readShades();
  await assert.rejects(axis(11).read.handleGetRequest({}), code => code === -70402);
  await assert.rejects(move(11, 30), code => code === -70402);
  await assert.rejects(button(2).handleSetRequest(true, {}), code => code === -70402);
  assert.equal(commands().length, 0);
  mock.rows.unshift(absent);
  await p.readShades();
  assert.equal(p.shades.get(11).accessory, original);
  assert.equal(await axis(11).read.handleGetRequest({}), 100);
});

test('failure of one cached reading is isolated from valid members', async t => {
  const { p, mock, axis } = await setup(t);
  mock.rows[0].error = true;
  mock.rows[1].positions = pos(0);
  await p.readShades();
  await assert.rejects(axis(11).read.handleGetRequest({}), code => code === -70402);
  assert.equal(await axis(22).read.handleGetRequest({}), 0);
  delete mock.rows[0].error;
  await p.readShades();
  assert.equal(await axis(11).read.handleGetRequest({}), 100);
});

test('two equivalent native scenes fall back to individual writes without choosing arbitrarily', async t => {
  const { p, mock, group, commands } = await setup(t);
  mock.scenes.push({ id: 3, name: base64('Also Closed') });
  mock.members.push(...mock.members.filter(m => m.sceneId === 1).map(m => ({ ...m, id: m.id + 200, sceneId: 3 })));
  await p.discoverScenes();
  await group();
  assert.equal(commands().length, 5);
  assert.ok(commands().every(c => c.method === 'PUT'));
});

test('rapid reversals finish on the newest press and skip the ones still waiting', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  await Promise.all([true, false, true].map(value => p.pair.on.handleSetRequest(value, {})));
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 2, sceneUrl + 2]);
  assert.equal(p.pair.on.value, true);
  mock.calls = [];
  await Promise.all([true, false].map(value => p.pair.on.handleSetRequest(value, {})));
  await until(() => commands().length === 3);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 2, sceneUrl + 1, sceneUrl + 1]);
  assert.equal(p.pair.on.value, false);
});

test('failed discovery does not count as the second missing snapshot for retiring a button', async t => {
  const { p, mock, commands } = await setup(t);
  mock.scenes.pop();
  mock.members = mock.members.filter(m => m.sceneId !== 2);
  await p.discoverScenes();
  assert.equal(p.switches.size, 2);
  mock.override = (url, send) => {
    if (url !== '/api/scenes') return false;
    send({}, 503);
    return true;
  };
  await p.discoverScenes();
  assert.equal(p.switches.size, 2);
  mock.override = undefined;
  await p.discoverScenes();
  assert.deepEqual([...p.switches.keys()], [1]);
  assert.equal(commands().length, 0);
});

test('a redirect or truncated response never follows up with a second movement', async t => {
  const { mock, button, commands } = await setup(t);
  for (const status of [302, 200]) {
    mock.override = (url, send) => {
      if (!url.startsWith(sceneUrl)) return false;
      send(status === 302 ? {} : '{"shadeIds":[11', status);
      return true;
    };
    await assert.rejects(button(2).handleSetRequest(true, {}), code => code === -70402);
  }
  assert.equal(commands().length, 2);
});

test('shutdown rejects unflushed writes and cannot send them later', async t => {
  const { p, api, move, commands } = await setup(t);
  const request = move(11, 75);
  await until(() => p.commands.batches.size === 1);
  api.emit('shutdown');
  await assert.rejects(request, code => code === -70402);
  assert.equal(p.commands.batches.size, 0);
  await wait(200);
  assert.equal(commands().length, 0);
});

test('shutdown cancels a stalled request, a queued scene and any subsequent hub jobs', async t => {
  const { p, api, mock, commands, button } = await setup(t);
  mock.override = url => url === '/api/hold';
  const held = p.hub.run(d => p.hub.request('hold', d), Date.now() + 5000);
  const queued = button(2).handleSetRequest(true, {});
  const outcomes = Promise.allSettled([held, queued]);
  await until(() => mock.calls.some(c => c.url === '/api/hold') && p.hub.jobs.length === 1);
  api.emit('shutdown');
  assert.ok((await outcomes).every(r => r.status === 'rejected'));
  await assert.rejects(p.hub.run(d => p.hub.shades(d), Date.now() + 5000), /shutting down/);
  assert.equal(p.hub.jobs.length, 0);
  assert.equal(commands().length, 0);
});

test('partial hub acknowledgements reject direct scene requests and never repeat them', async t => {
  const { p, mock, commands } = await setup(t);
  mock.override = (url, send) => {
    if (url !== sceneUrl + 1) return false;
    send({ scene: { id: 1, shadeIds: ids.slice(1) } });
    return true;
  };
  await assert.rejects(p.hub.run(d => p.hub.activate(p.scenes.get(1), d), Date.now() + 1000, true));
  assert.equal(commands().length, 1);
});

test('malformed inventory IDs cannot replace cached accessories or block a later good poll', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const restored = p.shades.get(11).accessory;
  for (const id of [-1, 11.25, 2 ** 53, Number.MAX_VALUE]) {
    mock.override = (url, send) => {
      if (url !== '/api/shades') return false;
      send({ shadeIds: [11], shadeData: [{ ...mock.rows[0], id }] });
      return true;
    };
    await p.readShades();
    assert.equal(p.shades.size, 6);
    assert.equal(p.shades.get(11).accessory, restored);
  }
  mock.override = undefined;
  await p.readShades();
  assert.equal(await p.pair.on.handleGetRequest({}), true);
  assert.deepEqual(commands(), []);
});

test('a published switch expires when a member ages out without another event', async t => {
  const { p, mock, commands } = await setup(t, pairing, { radioRefreshMinutes: 0 });
  for (const row of mock.rows) row.positions = pos(0);
  await p.readShades();
  p.shades.get(11).lastRead = Date.now() - 89800;
  await p.discoverScenes();
  assert.equal(await p.pair.on.handleGetRequest({}), false);
  await wait(250);
  await assert.rejects(p.pair.on.handleGetRequest({}), code => code === -70402);
  await p.readShades();
  assert.equal(await p.pair.on.handleGetRequest({}), false);
  assert.deepEqual(commands(), []);
});

test('a switch press always checks both catalogs and rejects a changed name or raw target', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const press = () => p.pair.on.handleSetRequest(true, {});
  const start = mock.calls.length;
  await press();
  await press();
  const original = mock.scenes[1].name;
  mock.scenes[1].name = base64('Replaced preset');
  await assert.rejects(press(), e => e === -70402);
  mock.scenes[1].name = original;
  const member = mock.members.find(m => m.sceneId === 2 && m.shadeId === 11);
  member.positions.position1++;
  await assert.rejects(press(), e => e === -70402);
  member.positions.position1--;
  await press();
  const reads = mock.calls.slice(start).filter(c => !c.url.startsWith(sceneUrl));
  assert.deepEqual(reads.map(x => x.url), Array(5).fill(['/api/scenes', '/api/scenemembers']).flat());
  assert.equal(commands().length, 3);
});

test('a disconnected activation is never replayed and the next command can reconnect', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  mock.override = (url, send, data, req) => {
    if (!url.startsWith(sceneUrl)) return false;
    req.socket.destroy();
    return true;
  };
  await assert.rejects(p.pair.on.handleSetRequest(true, {}), e => e === -70402);
  assert.equal(commands().length, 1);
  mock.override = undefined;
  await p.pair.on.handleSetRequest(false, {});
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 2, sceneUrl + 1]);
});

test('a hub gets its own connection, expires it after idle time and releases it on shutdown', async t => {
  const { p, api, mock } = await setup(t, pairing);
  await p.pair.on.handleSetRequest(false, {});
  const first = mock.sockets.at(-1);
  assert.equal(mock.sockets.at(-3), first);
  assert.equal(mock.sockets.at(-2), first);
  p.hub.lastResponse -= 1100;
  await p.pair.on.handleSetRequest(true, {});
  const next = mock.sockets.at(-1);
  assert.notEqual(first, next);
  assert.equal(mock.sockets.at(-3), next);
  api.emit('shutdown');
  await until(() => first.destroyed && next.destroyed);
});

test('a hub that closes each response can still validate and activate a preset', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  mock.override = (url, send, data, req, res) => {
    res.setHeader('Connection','close');
    return false;
  };
  await p.pair.on.handleSetRequest(true, {});
  assert.equal(new Set(mock.sockets.slice(-3)).size, 3);
  assert.equal(commands().length, 1);
});

function coveringHealth(p, a) {
  const get = type => {
    assert.equal(a.service.testCharacteristic(type), true);
    return a.service.getCharacteristic(type);
  };
  return {
    active: get(p.C.StatusActive), fault: get(p.C.StatusFault),
    readings: [a.read, a.write, get(p.C.PositionState)],
  };
}

async function assertOffline(p, a) {
  const { active, fault, readings } = coveringHealth(p, a);
  assert.equal(await active.handleGetRequest({}), false);
  assert.equal(await fault.handleGetRequest({}), p.C.StatusFault.GENERAL_FAULT);
  for (const c of readings) {
    await assert.rejects(c.handleGetRequest({}), code => code === -70402);
  }
  assert.equal(a.service.testCharacteristic(p.C.ObstructionDetected), false);
}

test('subscribers see a fault and same-position recovery, even without a HomeKit read', async t => {
  const { p, mock, axis, commands } = await setup(t);
  const shade = p.shades.get(11);
  const { active, fault, readings } = coveringHealth(p, axis(11));
  // Exercise HAP's actual change filtering with only the final network send stubbed.
  const hap = shade.accessory._associatedHAPAccessory;
  const events = [];
  hap.aid = 2;
  [active, fault, ...readings].forEach((c, i) => { c.iid = 10 + i; });
  hap._server = { sendEventNotifications: (aid, iid, value) => events.push([iid, value]) };
  t.after(() => { hap._server = undefined; });
  mock.rows[0].timedOut = true;
  await p.readShades();
  await p.readShades();
  assert.deepEqual(events, [[10, 0], [11, 1]]);
  await assertOffline(p, axis(11));
  assert.equal(await axis(22).read.handleGetRequest({}), 100);
  assert.equal(await coveringHealth(p, axis(22)).active.handleGetRequest({}), true);
  mock.rows[0].timedOut = false;
  await p.readShades();
  assert.deepEqual(events.slice(-5), [[12, 100], [13, 100], [14, 2], [10, 1], [11, 0]]);
  await p.readShades();
  assert.equal(events.length, 7);
  assert.equal(commands().length, 0);
});

test('a confirmed radio fault survives cached closed positions and a restart until a live reply', async t => {
  const { p, api, mock, axis, commands, move } = await setup(t);
  p.verifyMs = 5;
  mock.rows[0].positions = pos(0);
  let fail = true;
  let reads = 0;
  mock.override = (url, send) => {
    if (url !== '/api/shades/11?refresh=true') return false;
    reads++;
    send({ shade: { id: 11, positions: pos(0), timedOut: fail } });
    return true;
  };
  await move(11, 0);
  await until(() => p.shades.get(11).invalid);
  assert.equal(reads, 3);
  await p.readShades();
  await assertOffline(p, axis(11));
  const copy = acc => api.platformAccessory.deserialize(api.platformAccessory.serialize(acc));
  const cached = copy(p.shades.get(11).accessory);
  assert.equal(cached.context.radioFault, true);
  const quiet = new p.constructor(p.log, { ...p.config, radioRefreshMinutes: 0 }, api);
  quiet.configureAccessory(copy(cached));
  await quiet.start();
  await quiet.readShades();
  await assertOffline(quiet, quiet.shades.get(11).axes.get(1));
  assert.equal(quiet.shades.get(11).pending, undefined);
  assert.equal(reads, 3);
  const next = new p.constructor(p.log, p.config, api);
  next.hub.radioGapMs = 1;
  next.configureAccessory(cached);
  const restored = next.shades.get(11);
  await assertOffline(next, restored.axes.get(1));
  fail = false;
  await next.start();
  await until(() => !restored.pending);
  assert.equal(reads, 4);
  assert.equal(cached.context.radioFault, false);
  const { active, fault, readings } = coveringHealth(next, restored.axes.get(1));
  assert.equal(active.value, true);
  assert.equal(fault.value, 0);
  assert.deepEqual(await Promise.all(readings.map(c => c.handleGetRequest({}))), [0, 0, 2]);
  assert.equal(commands().length, 1);
});

test('a paired switch republishes Off when the last unknown member recovers closed', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  for (const row of mock.rows) row.positions = pos(0);
  await p.readShades();
  assert.equal(await p.pair.on.handleGetRequest({}), false);
  const events = [];
  p.pair.on.on('change', change => events.push([change.newValue, change.reason]));
  mock.rows[0].error = true;
  await p.readShades();
  await assert.rejects(p.pair.on.handleGetRequest({}), code => code === -70402);
  delete mock.rows[0].error;
  await p.readShades();
  assert.deepEqual(events, [[false, 'event']]);
  assert.equal(commands().length, 0);
});

test('stale, missing, multi-rail and tilt readings fail together and recover in place', async t => {
  const { p, mock, axis, commands } = await setup(t);
  mock.rows[0].type = 8;
  mock.rows[0].positions = { ...pos(65535), posKind2: 2, position2: 32768 };
  mock.rows[1].type = 16;
  mock.rows[1].positions = { posKind1: 3, position1: 65535 };
  await p.readShades();
  p.shades.get(11).lastRead -= 92000;
  const top = p.shades.get(11).axes.get(2);
  await assert.rejects(top.write.handleGetRequest({}), code => code === -70402);
  await assertOffline(p, axis(11));
  await assertOffline(p, top);
  const [leaving] = mock.rows.splice(1, 1);
  await p.readShades();
  assert.equal(await top.read.handleGetRequest({}), 50);
  await assertOffline(p, axis(22));
  const tilt = p.shades.get(22).axes.get(3);
  for (const c of [tilt.read, tilt.write]) {
    await assert.rejects(c.handleGetRequest({}), code => code === -70402);
  }
  mock.rows.push(leaving);
  await p.readShades();
  assert.equal(await tilt.read.handleGetRequest({}), -90);
  assert.equal(commands().length, 0);
});

test('upgrade checks each legacy covering once and respects quiet mode', async t => {
  const { p, api, mock, commands } = await setup(t);
  for (const minutes of [0, 15]) {
    const acc = api.platformAccessory.deserialize(api.platformAccessory.serialize(p.shades.get(11).accessory));
    const service = acc.getServiceById(p.S.WindowCovering, 'bottom');
    for (const c of [p.C.StatusActive, p.C.StatusFault]) service.removeCharacteristic(service.getCharacteristic(c));
    const next = new p.constructor(p.log, { ...p.config, radioRefreshMinutes: minutes }, api);
    next.hub.radioGapMs = 1;
    next.configureAccessory(acc);
    await next.start();
    await until(() => !next.shades.get(11).pending);
    await next.readShades();
    assert.equal(mock.calls.filter(c => c.url.endsWith('?refresh=true')).length, minutes ? 1 : 0);
    assert.equal(next.shades.get(11).accessory.UUID, acc.UUID);
  }
  assert.equal(commands().length, 0);
});

test('a press interrupts a stalled position check, which runs again without a fault', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const radio = [];
  let stalled = true;
  let dropped = false;
  mock.override = (url, send, data, req, res) => {
    if (!url.endsWith('?refresh=true')) return false;
    radio.push(Number(url.match(/shades\/(\d+)/)[1]));
    if (!stalled) return false;
    stalled = false;
    res.on('close', () => { dropped = true; });
    return true;
  };
  p.shades.get(66).lastRefresh = 0;
  p.config.refreshShades = true;
  await p.shades.get(66).axes.get(1).read.handleGetRequest({});
  await until(() => radio.length === 1);
  const start = Date.now();
  await p.pair.on.handleSetRequest(false, {});
  assert.ok(Date.now() - start < 1000);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 1]);
  assert.equal(dropped, true);
  await until(() => !p.shades.get(66).pending);
  // An unrelated blind still gets its check. The interruption is not a miss.
  assert.deepEqual(radio, [66, 66]);
  assert.ok(!p.shades.get(66).invalid);
  assert.ok(!mock.logs.some(([message]) => /Retrying|Cannot verify/.test(message)));
});

test('checks queued by opening Home are superseded when a press moves the same blinds', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const radio = [];
  mock.override = url => {
    if (!url.endsWith('?refresh=true')) return false;
    radio.push(url);
    return true;
  };
  for (const id of ids) p.shades.get(id).lastRefresh -= 6 * 60000;
  await p.pair.on.handleGetRequest({});
  await until(() => radio.length === 1);
  await p.pair.on.handleSetRequest(false, {});
  await until(() => p.hub.jobs.length === 0);
  await wait(50);
  assert.equal(commands().length, 1);
  assert.equal(radio.length, 1);
  assert.ok(ids.every(id => p.shades.get(id).pending && !p.shades.get(id).invalid));
  assert.equal(p.pair.on.value, false);
});

test('a command never interrupts another command, and shutdown ends an interrupted check', async t => {
  const { p, api, mock, commands, move } = await setup(t, pairing);
  let release;
  mock.override = (url, send) => {
    if (url.endsWith('?refresh=true')) return true;
    if (url !== sceneUrl + 1) return false;
    release = () => send({ scene: { shadeIds: ids } });
    return true;
  };
  p.shades.get(66).lastRefresh = 0;
  p.config.refreshShades = true;
  await p.shades.get(66).axes.get(1).read.handleGetRequest({});
  await until(() => mock.calls.some(c => c.url.endsWith('?refresh=true')));
  const first = p.pair.on.handleSetRequest(false, {});
  await until(() => release);
  const second = move(66, 0);
  await wait(250);
  assert.equal(commands().length, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(commands().length, 2);
  api.emit('shutdown');
  assert.equal(p.hub.jobs.length, 0);
  await wait(50);
  assert.equal(commands().length, 2);
});

test('a moved blind that misses two checks stays available and settles on the third', async t => {
  const { p, mock, axis, commands, move } = await setup(t);
  p.verifyMs = 5;
  let reads = 0;
  mock.override = (url, send) => {
    if (!url.endsWith('?refresh=true')) return false;
    send({ shade: { id: 11, positions: pos(0), timedOut: ++reads < 3 } });
    return true;
  };
  const { fault } = coveringHealth(p, axis(11));
  const faults = [];
  fault.on('change', change => faults.push(change.newValue));
  await move(11, 0);
  await until(() => !p.shades.get(11).pending);
  assert.equal(reads, 3);
  assert.ok(!faults.includes(1));
  assert.equal(await axis(11).read.handleGetRequest({}), 0);
  assert.equal(commands().length, 1);
});

test('a slow motor that answers after six seconds is a good reading, not a miss', async t => {
  const { p, mock, axis, move } = await setup(t);
  p.verifyMs = 5;
  let reads = 0;
  mock.override = async (url, send) => {
    if (!url.endsWith('?refresh=true')) return false;
    reads++;
    await wait(6200);
    send({ shade: { id: 11, positions: pos(0), timedOut: false } });
    return true;
  };
  await move(11, 0);
  await wait(6400);
  await until(() => !p.shades.get(11).pending);
  assert.equal(reads, 1);
  assert.equal(await axis(11).read.handleGetRequest({}), 0);
  assert.ok(!mock.logs.some(([message]) => /Retrying|Cannot verify/.test(message)));
});

// Acknowledges every target like the real hub. A motor given a new target
// while it travels only stops, and starts again on the next command.
function motors(mock, travel = 300) {
  const state = new Map();
  const at = id => {
    const m = state.get(id) ?? { from: 100, to: 100, start: 0 };
    const gone = (Date.now() - m.start) * 100 / travel;
    const distance = m.to - m.from;
    return Math.abs(distance) <= gone ? m.to : m.from + Math.sign(distance) * gone;
  };
  const drive = (id, to) => {
    const now = at(id);
    const m = state.get(id);
    const moving = m && now !== m.to;
    state.set(id, { from: now, to: moving && m.to !== to ? now : to, start: Date.now() });
  };
  mock.override = (url, send, data) => {
    const id = Number(url.match(/shades\/(\d+)/)?.[1]);
    if (url.endsWith('?refresh=true')) {
      send({ shade: { id, positions: pos(Math.round(at(id) * 655.35)), timedOut: false } });
      return true;
    }
    if (data) drive(id, Math.round(data.shade.positions.position1 / 655.35));
    if (url.startsWith(sceneUrl)) for (const n of ids) drive(n, url === sceneUrl + 1 ? 0 : n === 11 ? 76 : 100);
    return false;
  };
  return { at, drive };
}

const raws = calls => calls.map(c => c.data.shade.positions.position1);

test('a quick second press reverses a moving blind instead of leaving it stopped', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  const { at } = motors(mock);
  p.verifyMs = 400;
  await move(11, 0);
  await wait(60);
  await move(11, 100);
  assert.equal(axis(11).write.value, 100);
  await until(() => !p.shades.get(11).pending);
  assert.equal(at(11), 100);
  assert.equal(axis(11).read.value, 100);
  assert.deepEqual(raws(commands()), [0, 65535, 65535]);
  assert.ok(!mock.logs.some(([message]) => message.includes('did not reach')));
});

test('changing the target while moving the same way also restarts the blind', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  const { at } = motors(mock, 600);
  p.verifyMs = 500;
  await move(11, 0);
  await move(11, 40);
  await until(() => !p.shades.get(11).pending);
  assert.equal(at(11), 40);
  assert.equal(axis(11).read.value, 40);
  assert.equal(commands().length, 3);
});

test('a slow blind stays in motion until its position settles', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  motors(mock, 900);
  p.verifyMs = 150;
  p.settleMs = 150;
  await move(11, 0);
  await until(() => axis(11).read.value < 95);
  assert.ok(axis(11).read.value > 0);
  assert.equal(axis(11).write.value, 0);
  assert.equal(axis(11).service.getCharacteristic(p.C.PositionState).value, p.C.PositionState.DECREASING);
  await until(() => !p.shades.get(11).pending);
  assert.equal(axis(11).read.value, 0);
  assert.equal(axis(11).service.getCharacteristic(p.C.PositionState).value, p.C.PositionState.STOPPED);
  assert.equal(commands().length, 1);
  assert.ok(!mock.logs.some(([message]) => message.includes('did not reach')));
});

test('a blind stuck short of its target is reported once without being sent again', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  p.verifyMs = 5;
  mock.override = (url, send) => {
    if (!url.endsWith('?refresh=true')) return false;
    send({ shade: { id: 11, positions: pos(54394), timedOut: false } });
    return true;
  };
  await move(11, 0);
  await until(() => !p.shades.get(11).pending);
  assert.equal(axis(11).read.value, 83);
  assert.equal(axis(11).write.value, 83);
  assert.equal(commands().length, 1);
  assert.equal(mock.logs.filter(([message]) => message.includes('did not reach')).length, 1);
});

test('a redirected blind that still stops short gets exactly one more command', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  p.verifyMs = 400;
  mock.override = (url, send) => {
    if (!url.endsWith('?refresh=true')) return false;
    send({ shade: { id: 11, positions: pos(32768), timedOut: false } });
    return true;
  };
  await move(11, 0);
  await move(11, 100);
  await until(() => !p.shades.get(11).pending);
  await wait(60);
  assert.deepEqual(raws(commands()), [0, 65535, 65535, 65535]);
  assert.equal(axis(11).read.value, 50);
});

test('waiting presses collapse to the newest value and every tap succeeds', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  let release;
  mock.override = (url, send, data) => {
    if (!data || release) return false;
    release = () => send({ shade: { id: 11, ...data.shade } });
    return true;
  };
  const taps = [move(11, 0, {})];
  await until(() => release);
  for (const value of [100, 0, 100]) {
    taps.push(move(11, value, {}));
    await wait(200);
  }
  assert.equal(commands().length, 1);
  release();
  await Promise.all(taps);
  await until(() => commands().length === 3 && !p.hub.active);
  assert.deepEqual(raws(commands()), [0, 65535, 65535]);
  assert.equal(axis(11).write.value, 100);
});

test('a newer press cancels the repeat of an older one', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  const { at } = motors(mock, 600);
  p.verifyMs = 700;
  let hold = true;
  const simulate = mock.override;
  mock.override = async (url, send, data) => {
    if (data?.shade.positions.position1 === 65535 && hold) { hold = false; await wait(250); }
    return simulate(url, send, data);
  };
  await move(11, 0, {});
  const second = move(11, 100, {});
  await until(() => commands().length === 2);
  const third = move(11, 0, {});
  await Promise.all([second, third]);
  await until(() => !p.shades.get(11).pending);
  assert.equal(at(11), 0);
  assert.equal(axis(11).read.value, 0);
  assert.equal(raws(commands()).at(-1), 0);
});

test('a waiting blind command is never moved ahead of a later room command', async t => {
  const { p, mock, move, axis, commands } = await setup(t, pairing);
  let release;
  mock.override = (url, send, data) => {
    if (!data || release) return false;
    release = () => send({ shade: { id: 66, ...data.shade } });
    return true;
  };
  const jobs = [move(66, 0, {})];
  await until(() => release);
  jobs.push(move(11, 50, {}));
  await wait(200);
  jobs.push(p.pair.on.handleSetRequest(false, {}));
  jobs.push(move(11, 30, {}));
  await wait(200);
  release();
  await Promise.all(jobs);
  assert.deepEqual(commands().slice(1, 4).map(c => c.data?.shade.positions.position1 ?? c.url), [32768, sceneUrl + 1, 19661]);
  assert.equal(axis(11).write.value, 30);
});

test('a quick second press on the room switch reverses every blind', async t => {
  const { p, mock, commands } = await setup(t, pairing);
  const { at } = motors(mock);
  p.verifyMs = 400;
  await p.pair.on.handleSetRequest(false, {});
  await wait(60);
  await p.pair.on.handleSetRequest(true, {});
  await until(() => ids.every(id => !p.shades.get(id).pending));
  assert.deepEqual(ids.map(at), [76, 100, 100, 100, 100]);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 1, sceneUrl + 2, sceneUrl + 2]);
  assert.equal(p.pair.on.value, true);
});

test('a press after an expired waiting press is sent instead of joining it', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  let release;
  mock.override = (url, send) => {
    if (url !== '/api/block' || release) return false;
    release = () => send({ ok: true });
    return true;
  };
  const blocked = p.hub.run(d => p.hub.request('block', d), Date.now() + 5000);
  await until(() => release);
  const expired = assert.rejects(move(11, 0, {}), code => code === -70408);
  await until(() => p.hub.jobs.length === 1);
  // Expire the queued press now instead of waiting out its 7.5 seconds.
  p.hub.jobs[0].deadline = Date.now() - 1;
  release();
  await blocked;
  await expired;
  assert.equal(commands().length, 0);
  const next = move(11, 100, {}).then(() => 'sent');
  assert.equal(await Promise.race([next, wait(1000, 'stuck')]), 'sent');
  assert.deepEqual(raws(commands()), [65535]);
  assert.equal(axis(11).write.value, 100);
});

test('startup lists the IDs needed to pair two scenes', async t => {
  const { mock } = await setup(t);
  const lines = mock.logs.map(([message]) => message);
  assert.ok(lines.includes('Shade 11: Blind 11'));
  assert.ok(lines.includes('Scene 1: Close Blinds'));
  assert.ok(lines.includes('Scene 2: Open Blinds'));
});

// The real hub needs about 1.6 seconds for each blind and moves one at a time,
// so five separate commands take longer than HomeKit waits for one answer.
function slowly(mock, delay = 1620) {
  const answer = mock.override;
  mock.override = async (url, send, data, ...rest) => {
    if (data) await wait(delay);
    return answer ? answer(url, send, data, ...rest) : false;
  };
}

test('five separate blinds on a slow hub all move and none reports an error', async t => {
  const { p, mock, group, commands, axis } = await setup(t);
  slowly(mock);
  p.verifyMs = 60000;
  const start = Date.now();
  await group(47);
  assert.ok(Date.now() - start < 8500, 'HomeKit gives up after nine seconds');
  await until(() => commands().length === 5 && !p.hub.active);
  assert.deepEqual(raws(commands()), ids.map(() => 30801));
  assert.deepEqual(ids.map(id => axis(id).write.value), ids.map(() => 47));
  assert.ok(!mock.logs.some(([message]) => /timed out|unconfirmed|not sent/.test(message)));
});

test('a second press for five blinds on a slow hub reaches every blind', async t => {
  const { p, mock, group, axis } = await setup(t);
  const { at } = motors(mock, 10000);
  slowly(mock);
  p.verifyMs = 60000;
  const first = group(30);
  await wait(4000);
  await Promise.all([first, group(90)]);
  await until(() => !p.hub.active && !p.hub.jobs.length, 20000);
  assert.deepEqual(ids.map(id => axis(id).write.value), ids.map(() => 90));
  await until(() => ids.every(id => at(id) === 90), 12000);
  const sent = new Map(mock.calls.filter(c => c.method === 'PUT').map(c => [c.url, c.data.shade.positions.position1]));
  assert.deepEqual([...sent.values()], ids.map(() => 58982));
  assert.ok(!mock.logs.some(([message]) => /timed out|unconfirmed|not sent/.test(message)));
});

test('five separate blinds on a silent hub all fail in time and the waiting ones are never sent', async t => {
  const { p, mock, move, commands } = await setup(t);
  mock.override = (url, send, data) => Boolean(data);
  const start = Date.now();
  const results = await Promise.allSettled(ids.map(id => move(id, 47)));
  assert.ok(Date.now() - start < 8500);
  assert.ok(results.every(r => r.status === 'rejected' && r.reason === -70408));
  await until(() => !p.hub.active && !p.hub.jobs.length, 10000);
  assert.equal(commands().length, 2);
});

test('a press accepted while waiting but never sent is corrected from the blind itself', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  p.verifyMs = 20;
  let release;
  mock.override = (url, send, data) => {
    if (data) release = () => send({ shade: { id: 11, ...data.shade } });
    else if (url.endsWith('?refresh=true')) send({ shade: { id: 22, positions: pos(65535), timedOut: false } });
    else return false;
    return true;
  };
  const first = move(11, 47);
  await until(() => release);
  const second = move(22, 47);
  await until(() => p.hub.jobs.length === 1);
  // Reach the answer time now, as if the hub had just acknowledged a command.
  p.hub.lastCommand = Date.now();
  p.shades.get(22).latest.clocks[0]._onTimeout();
  await second;
  assert.equal(axis(22).write.value, 47);
  // Then let the press expire before its turn comes.
  p.hub.jobs[0].deadline = Date.now() - 1;
  release();
  await first;
  await until(() => axis(22).write.value === 100);
  assert.ok(!commands().some(c => c.url === '/api/shades/22'));
});

// Answers a direct check with a position, or like a blind that did not hear it.
function radio(mock, answer) {
  mock.override = (url, send) => {
    if (!url.endsWith('?refresh=true')) return false;
    const id = Number(url.match(/shades\/(\d+)/)[1]);
    const at = answer(id);
    send({ shade: { id, positions: pos(at ?? 0), timedOut: at === undefined } });
    return true;
  };
}
const logged = (mock, text) => mock.logs.filter(([message]) => message.includes(text)).length;
const checkNow = shade => { shade.lastRefresh = 0; };

test('an idle blind that misses checks keeps its position, the switch keeps working and it recovers', async t => {
  const { p, mock, axis, commands } = await setup(t, pairing);
  const shade = p.shades.get(22);
  let answer;
  radio(mock, id => id === 22 ? answer : 65535);
  p.idleMs = 20;
  checkNow(shade);
  p.pair.refreshIfDue();
  await until(() => shade.misses >= 3);
  assert.equal(await axis(22).read.handleGetRequest({}), 100);
  assert.equal(axis(22).service.getCharacteristic(p.C.StatusFault).value, 0);
  assert.equal(await p.pair.on.handleGetRequest({}), true);
  // The hub's own list may flag the miss, and it may show a move from its app.
  Object.assign(mock.rows[1], { timedOut: true });
  shade.lastRead = Date.now() - 89000;
  await p.readShades();
  assert.ok(Date.now() - shade.lastRead < 5000);
  assert.equal(await axis(22).read.handleGetRequest({}), 100);
  Object.assign(mock.rows[1], { timedOut: false, positions: pos(32768) });
  await p.readShades();
  assert.equal(axis(22).read.value, 50);
  answer = 65535;
  await until(() => !shade.pending);
  assert.equal(axis(22).read.value, 100);
  assert.equal(logged(mock, 'missed a position check'), 1);
  assert.equal(logged(mock, 'answered again'), 1);
  assert.equal(logged(mock, 'Cannot verify'), 0);
  assert.equal(commands().length, 0);
});

test('an idle blind that stays silent for hours is reported, and a hub outage still is within minutes', async t => {
  const { p, mock, axis } = await setup(t, pairing);
  const shade = p.shades.get(22);
  radio(mock, id => id === 22 ? undefined : 65535);
  p.idleMs = 10;
  checkNow(shade);
  p.pair.refreshIfDue();
  await until(() => shade.misses >= 2);
  shade.lastRead = Date.now() - 90001;
  await assert.rejects(axis(22).read.handleGetRequest({}), code => code === -70402);
  await p.readShades();
  assert.equal(await axis(22).read.handleGetRequest({}), 100);
  shade.silentSince = Date.now() - p.patienceMs;
  await until(() => shade.invalid);
  assert.equal(axis(22).service.getCharacteristic(p.C.StatusFault).value, 1);
});

test('a blind that never heard its command gets it once more', async t => {
  const { p, mock, move, axis, commands } = await setup(t);
  p.verifyMs = 20;
  radio(mock, () => commands().length > 1 ? 0 : 65535);
  await move(11, 0);
  await until(() => !p.shades.get(11).pending);
  assert.deepEqual(raws(commands()), [0, 0]);
  assert.equal(axis(11).read.value, 0);
  assert.equal(logged(mock, 'did not move from 100%'), 1);
  assert.equal(logged(mock, 'did not reach'), 0);
});

test('a blind missed by a scene is sent alone, and one that never moves is reported after one repeat', async t => {
  const { p, mock, group, axis, commands } = await setup(t);
  p.verifyMs = 20;
  radio(mock, id => id === 22 ? 65535 : 0);
  await group();
  await until(() => ids.every(id => !p.shades.get(id).pending));
  await wait(100);
  assert.deepEqual(commands().map(c => c.url), [sceneUrl + 1, '/api/shades/22']);
  assert.equal(axis(22).read.value, 100);
  assert.equal(logged(mock, 'did not reach'), 1);
});

test('a missed command is not repeated after a newer press, too much time or an unknown start', async t => {
  const { p, mock, move, commands } = await setup(t);
  p.verifyMs = 60;
  radio(mock, () => 65535);
  // Too late.
  await move(11, 0);
  p.shades.get(11).pending.origin.started = Date.now() - 90001;
  await until(() => !p.shades.get(11).pending);
  assert.equal(commands().length, 1);
  // The position before the command was not known.
  p.shades.get(22).uncertain = true;
  await move(22, 0);
  await until(() => !p.shades.get(22).pending);
  assert.equal(commands().length, 2);
  // Replaced by a press that asks for where the blind already is.
  p.verifyMs = 400;
  await move(33, 0);
  await move(33, 100);
  await until(() => !p.shades.get(33).pending);
  await wait(50);
  assert.equal(raws(commands().filter(c => c.url.endsWith('/33'))).filter(raw => raw === 0).length, 1);
});
