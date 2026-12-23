// One process per Homebridge settings dialog.
'use strict';
const { HomebridgePluginUiServer } = require('@homebridge/plugin-ui-utils');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { address, find, HubError, read } = require('./hub.js');

const ALIAS = 'PowerView';
const NAMES = [ALIAS, 'homebridge-powerview-gen2.' + ALIAS];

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
  constructor() {
    super();
    this.onRequest('/open', data => this.answer(() => this.open(data)));
    this.ready();
  }

  async answer(action) {
    try {
      return { status: 'connected', ...await action() };
    } catch (error) {
      // Homebridge logs uncaught errors. Send the page a reason instead.
      return { status: error instanceof HubError ? error.reason : 'storage' };
    }
  }

  async open({ host } = {}) {
    const wanted = host ? address(host) : '';
    const config = JSON.parse(readFileSync(this.homebridgeConfigPath, 'utf8'));
    const blocks = (config.platforms ?? []).filter(p => NAMES.includes(p?.platform));
    if (blocks.length > 1) throw new HubError('multiple');
    if (!blocks.length) this.bridge ??= await childBridge(config);
    const hub = wanted ? { ...await read(wanted), host: wanted } : await find();
    return { ...hub, bridge: this.bridge, file: this.savedFile() };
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
}

new PowerViewSettings();
