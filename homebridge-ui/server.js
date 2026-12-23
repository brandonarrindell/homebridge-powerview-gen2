// One process per Homebridge settings dialog.
'use strict';
const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const hub = require('./hub.js');
const { HubError } = hub;

const ALIAS = 'PowerView';
const NAMES = [ALIAS, 'homebridge-powerview-gen2.' + ALIAS];
const pairsOf = value => (Array.isArray(value) ? value : [value]).filter(pair => pair && typeof pair === 'object');

// A first install gets its own child bridge. Never regenerate an existing identity.
async function childBridge(config) {
  const used = JSON.stringify(config).toUpperCase();
  let username;
  do {
    username = '0E:' + randomBytes(5).toString('hex').match(/../g).join(':').toUpperCase();
  } while (used.includes(username));
  for (let tries = 0; tries < 10; tries++) {
    const port = await new Promise((resolve, reject) => {
      const server = createServer().once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    if (!used.includes(String(port))) return { name: ALIAS, username, port };
  }
  throw new HubError('storage');
}

class PowerViewSettings extends HomebridgePluginUiServer {
  // Scenes this screen made, now or earlier. No other scene is ever changed.
  owned = new Set();
  // Scenes made by this dialog, removed again if their switch is never saved.
  created = new Set();
  // Where shades were before saving moved them.
  origins = new Map();

  constructor() {
    super();
    this.handle('/open', data => this.open(data));
    this.handle('/save', data => this.save(data));
    this.handle('/delete', data => this.remove(data));
    // Closing the dialog disconnects this process, and Homebridge asks it to
    // stop twice. Finish what was started first, such as returning shades.
    process.on('SIGTERM', () => {
      if (process.connected) process.exit();
      this.finishing ??= this.finish();
    });
    this.ready();
  }

  handle(path, action) {
    this.onRequest(path, async data => {
      const job = (this.job ?? Promise.resolve()).then(() => action(data ?? {}));
      this.job = job.catch(() => {});
      try {
        return { status: 'connected', ...await job };
      } catch (error) {
        // Homebridge logs uncaught errors. Send the page a reason instead.
        return { status: error instanceof HubError ? error.reason : 'storage' };
      }
    });
  }

  platforms() {
    const config = JSON.parse(readFileSync(this.homebridgeConfigPath, 'utf8'));
    return { config, blocks: (config.platforms ?? []).filter(p => NAMES.includes(p?.platform)) };
  }

  // Switches can also live in this file. The platform settings replace it.
  savedFile() {
    try {
      return JSON.parse(readFileSync(join(this.homebridgeStoragePath, 'powerview-scene-switch.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async open({ host }) {
    const wanted = host ? hub.address(host) : '';
    const { config, blocks } = this.platforms();
    if (blocks.length > 1) throw new HubError('multiple');
    if (!blocks.length) this.bridge ??= await childBridge(config);
    const state = wanted ? { ...await hub.read(wanted), host: wanted } : await hub.find();
    this.host = state.host || hub.DEFAULT_HOST;
    // A scene renamed in the PowerView app belongs to the user again.
    this.owned = new Set(this.created);
    for (const pair of pairsOf(blocks[0]?.sceneSwitch)) {
      if (pair.createdScenes !== true) continue;
      for (const [id, name] of [[pair.openSceneId, pair.name + ' Open'], [pair.closeSceneId, pair.name + ' Close']]) {
        if (state.scenes.some(scene => scene.id === id && scene.name === name)) this.owned.add(id);
      }
    }
    return { ...state, bridge: this.bridge, file: this.savedFile() };
  }

  // Create a switch's two scenes, or change only what differs in them.
  async save({ up, down, name, shades }) {
    if (!this.host) throw new HubError('missing');
    const state = await hub.read(this.host);
    const known = new Map(state.shades.map(shade => [shade.id, shade]));
    name = String(name ?? '').trim();
    if (!name || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name) || !Array.isArray(shades) || shades.length < 2
        || new Set(shades.map(s => s?.id)).size !== shades.length
        || !shades.every(s => known.has(s?.id) && Number.isInteger(s.open) && s.open >= 1 && s.open <= 100)) throw new HubError('input');

    const editing = up !== undefined || down !== undefined;
    const existing = id => state.scenes.find(scene => scene.id === id);
    if (editing && !(up !== down && [up, down].every(id => this.owned.has(id) && existing(id)))) throw new HubError('changed');
    const names = { open: name + ' Open', close: name + ' Close' };
    const taken = scene => ![up, down].includes(scene.id) && Object.values(names).some(n => n.toLowerCase() === scene.name.toLowerCase());
    if (state.scenes.some(taken)) throw new HubError('duplicate');

    const rooms = shades.map(s => known.get(s.id).roomId).filter(Number.isInteger);
    const count = id => rooms.filter(room => room === id).length;
    const roomId = rooms.sort((a, b) => count(b) - count(a))[0] ?? state.rooms[0]?.id;
    if (roomId === undefined) throw new HubError('room');

    let done = 0;
    try {
      // Shades still returning from an earlier save start over after this one.
      this.token = undefined;
      const steps = [];
      const plan = (label, action) => steps.push({ label, action });
      const scene = { close: down, open: up };
      if (!editing) {
        for (const kind of ['close', 'open']) {
          plan(names[kind], async () => {
            const fresh = await hub.createScene(this.host, names[kind], roomId);
            if (existing(fresh)) throw new HubError('write');
            scene[kind] = fresh;
            this.owned.add(fresh);
            this.created.add(fresh);
          });
        }
      }
      for (const [kind, id] of [['close', down], ['open', up]]) {
        const targets = new Map((editing ? existing(id).targets : []).map(t => [t.id, t.axes]));
        for (const shadeId of targets.keys()) {
          if (!shades.some(s => s.id === shadeId)) plan('', () => hub.removeShade(this.host, id, shadeId));
        }
        for (const { id: shadeId, open } of shades) {
          const axes = targets.get(shadeId);
          const raw = axes?.length === 1 && axes[0].kind === 1 ? axes[0].raw : undefined;
          if (raw !== undefined && (kind === 'open' ? raw > 0 && hub.percent(raw) === open : raw === 0)) continue;
          const shade = known.get(shadeId);
          plan(shade.name, async () => {
            // The hub can miss changes made with a remote, so ask the shade.
            if (!this.origins.has(shadeId)) {
              const position = await hub.positionOf(this.host, shadeId) ?? shade.position;
              if (position !== undefined) this.origins.set(shadeId, position);
            }
            await hub.setShade(this.host, scene[kind], shadeId, kind === 'open' ? hub.rawOf(open) : 0);
          });
        }
      }
      // Names go last, because they mark the scenes as this screen's own.
      const renames = editing ? [['close', down], ['open', up]].filter(([kind, id]) => existing(id).name !== names[kind]) : [];
      for (const [kind, id] of renames) plan(names[kind], () => hub.renameScene(this.host, id, names[kind], roomId));
      try {
        for (const { label, action } of steps) {
          this.pushEvent('progress', { done, total: steps.length, label });
          await action();
          done++;
        }
        const fresh = await hub.read(this.host);
        if (!this.matches(fresh, scene, names, shades)) throw new HubError('write');
        return { ...fresh, up: scene.open, down: scene.close };
      } catch (error) {
        if (editing) {
          if (done > steps.length - renames.length) {
            for (const [, id] of renames) await hub.renameScene(this.host, id, existing(id).name, roomId).catch(() => {});
          }
          throw done ? new HubError('partial') : error;
        }
        await this.undo(state.scenes, Object.values(names));
        throw error;
      }
    } finally { this.putBack(); }
  }

  // Remove a new switch's scenes, even if the hub's reply to creating one was lost.
  async undo(before, names) {
    try {
      const { scenes } = await hub.read(this.host);
      for (const { id, name } of scenes) {
        if (names.includes(name) && !before.some(scene => scene.id === id)) await this.discard(id);
      }
    } catch { throw new HubError('leftover'); }
  }

  async discard(id) {
    await hub.deleteScene(this.host, id);
    this.owned.delete(id);
    this.created.delete(id);
  }

  matches(state, scene, names, shades) {
    return ['open', 'close'].every(kind => {
      const found = state.scenes.find(s => s.id === scene[kind]);
      return found?.name === names[kind] && found.targets.length === shades.length && shades.every(({ id, open }) => {
        const axes = found.targets.find(t => t.id === id)?.axes;
        return axes?.length === 1 && axes[0].kind === 1 && (kind === 'open' ? hub.percent(axes[0].raw) === open : axes[0].raw === 0);
      });
    });
  }

  async remove({ up, down }) {
    if (!this.host) throw new HubError('missing');
    for (const id of [up, down]) if (this.owned.has(id)) await this.discard(id);
    return hub.read(this.host);
  }

  // Shades move as their scene is saved. Return each one to where it was.
  putBack() {
    if (!this.origins.size) return;
    const token = this.token = {};
    this.returning = this.returnShades(token).catch(() => {});
  }

  async returnShades(token) {
    const total = this.origins.size;
    const failed = [];
    const shades = new Map([...this.origins].map(([id, position]) => [id, { position, tries: 0 }]));
    const end = Date.now() + 240000;
    const report = () => this.pushEvent('shades', { done: total - shades.size, total, failed });
    report();
    // Motors take a moment to start.
    await delay(3000);
    while (shades.size) {
      for (const [id, shade] of shades) {
        if (this.token !== token) return;
        const now = await hub.positionOf(this.host, id);
        if (this.token !== token) return;
        const settled = now !== undefined && shade.last !== undefined && Math.abs(now - shade.last) <= 1;
        const back = settled && Math.abs(now - shade.position) <= 1;
        // A moving motor stops when it gets a new target, so wait until it rests.
        if (settled && !back && shade.tries < 2) {
          shade.tries++;
          shade.last = undefined;
          await hub.moveShade(this.host, id, shade.position).catch(() => {});
        } else if (back || settled || Date.now() > end) {
          if (!back) failed.push(id);
          shades.delete(id);
          this.origins.delete(id);
          report();
        } else if (now !== undefined) shade.last = now;
      }
      if (shades.size) await delay(2500);
    }
  }

  async finish() {
    await this.job;
    try {
      if (this.created.size) {
        // Homebridge may still be saving the switch.
        await delay(3000);
        const { blocks } = this.platforms();
        const kept = new Set(blocks.flatMap(b => pairsOf(b.sceneSwitch)).flatMap(pair => [pair.openSceneId, pair.closeSceneId]));
        for (const id of this.created) if (!kept.has(id)) await this.discard(id);
      }
    } catch { /* Leave the scenes if the saved settings cannot be verified. */ }
    await this.returning;
    process.exit();
  }
}

new PowerViewSettings();
