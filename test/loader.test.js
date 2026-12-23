'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { HomebridgeAPI } = require('../node_modules/homebridge/dist/api.js');
const { Plugin } = require('../node_modules/homebridge/dist/plugin.js');

const dir = resolve(process.env.POWERVIEW_NATIVE || join(__dirname, `../out/${process.platform}-${process.arch}`));
const manifest = require(join(dir, 'package.json'));

async function load(t) {
  const api = new HomebridgeAPI();
  const storage = fs.mkdtempSync(join(tmpdir(), 'powerview-test-'));
  api.user = { storagePath: () => storage };
  const logs = [];
  const log = Object.assign(() => {}, { warn: message => logs.push(message) });
  t.after(() => {
    api.emit('shutdown');
    fs.rmSync(storage, { recursive: true, force: true });
  });
  let Platform;
  api.on('registerPlatform', (name, ctor, plugin) => {
    assert.equal(plugin, 'homebridge-powerview-gen2');
    assert.equal(name, 'PowerView');
    Platform = ctor;
  });
  const plugin = new Plugin(manifest.name, dir, manifest);
  await plugin.load();
  plugin.initialize(api);
  assert.equal(typeof Platform, 'function');
  return { api, logs, file: join(storage, 'powerview-scene-switch.json'),
    construct: config => new Platform(log, { host: '127.0.0.1:1', ...config }, api) };
}

test('package only ships the native plugin, settings form, README and licenses for the right platform', () => {
  assert.deepEqual(manifest.os, [process.platform]);
  assert.deepEqual(manifest.cpu, [process.arch]);
  assert.equal(manifest.main, './powerview.node');
  assert.deepEqual(Object.keys(manifest.dependencies), manifest.bundleDependencies);
  assert.equal(manifest.scripts, undefined);
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).filter(p => !/^(licenses|node_modules)/.test(p)).sort(),
    ['README.md', 'config.schema.json', 'homebridge-ui', 'homebridge-ui/hub.js', 'homebridge-ui/public',
      'homebridge-ui/public/index.html', 'homebridge-ui/public/settings.css', 'homebridge-ui/public/settings.js',
      'homebridge-ui/server.js', 'package.json', 'powerview.node']);
});

test('Homebridge loads the addon, reads the private settings file and restores the same switch', async t => {
  const { api, file, construct, logs } = await load(t);
  const spec = { name: 'Office', openSceneId: 2, closeSceneId: 1, shadeIds: [11, 22] };
  fs.writeFileSync(file, JSON.stringify(spec));
  const platform = construct({ radioRefreshMinutes: 0 });
  assert.equal(platform.radioMinutes, 0);
  assert.equal(platform.pair.key, 'powerview-pair:2:1');
  const id = api.hap.uuid.generate(platform.pair.key);
  const cached = new api.platformAccessory('Office', id);
  cached.context.scenePair = platform.pair.key;
  platform.configureAccessory(cached);
  assert.equal(platform.pair.accessory, cached);
  assert.equal(cached.UUID, id);
  assert.equal(cached.services.filter(s => s instanceof api.hap.Service.Switch).length, 1);
  assert.equal(logs.length, 0);
  assert.equal(construct({ sceneSwitch: null }).pairs.size, 0);
});

test('bad on-disk settings retain cached switches and reject writes without sending any command', async t => {
  const { api, file, construct, logs } = await load(t);
  fs.writeFileSync(file, '{malformed');
  const platform = construct({});
  assert.equal(platform.invalidPair, true);
  const cached = new api.platformAccessory('Office', api.hap.uuid.generate('powerview-pair:2:1'));
  cached.context.scenePair = 'powerview-pair:2:1';
  platform.configureAccessory(cached);
  assert.equal(platform.oldPairs[0], cached);
  const on = cached.getService(api.hap.Service.Switch).getCharacteristic(api.hap.Characteristic.On);
  await assert.rejects(on.handleSetRequest(true, {}), e => e === api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(platform.hub.jobs.length, 0);
  assert.equal(platform.hub.active, undefined);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /malformed/);
});

test('invalid host and extreme numeric input cannot escape the callback or poison later instances', async t => {
  const { construct, logs } = await load(t);
  for (const host of ['user@localhost', '127.0.0.1/path', 'bad host']) {
    assert.throws(() => construct({ host }), /PowerView host/);
  }
  const p = construct({ radioRefreshMinutes: 1e30 });
  assert.equal(p.radioMinutes, 15);
  assert.equal(logs.length, 1);
  assert.equal(typeof p.configureAccessory, 'function');
});

test('an unreadable pair file is distinguished from a missing file', async t => {
  const { file, construct, logs } = await load(t);
  assert.equal(construct({}).pairs.size, 0);
  assert.equal(logs.length, 0);
  fs.mkdirSync(file);
  assert.equal(construct({}).invalidPair, true);
  assert.equal(logs.length, 1);
});

test('the settings form matches the platform and its options are accepted', async t => {
  const { construct, logs } = await load(t);
  const schema = require(join(dir, 'config.schema.json'));
  assert.equal(schema.pluginAlias, 'PowerView');
  assert.equal(schema.pluginType, 'platform');
  const { properties } = schema.schema;
  const pair = { name: 'Office', openSceneId: 2, closeSceneId: 1, shadeIds: [11, 22], createdScenes: true };
  assert.deepEqual(Object.keys(properties.sceneSwitch.items.properties), Object.keys(pair));
  const config = { host: '127.0.0.1:1', sceneSwitch: [pair], radioRefreshMinutes: properties.radioRefreshMinutes.default,
    refreshShades: true, forceRollerShades: [], forceTopBottomShades: [], forceHorizontalShades: [], forceVerticalShades: [] };
  assert.deepEqual(Object.keys(properties).sort(), ['name', ...Object.keys(config)].sort());
  const platform = construct(config);
  assert.equal(platform.pairs.size, 1);
  assert.equal(platform.radioMinutes, 15);
  assert.equal(logs.length, 0);
});
