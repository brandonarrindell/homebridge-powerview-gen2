// Preloaded into the settings helper. Only simulated hubs on loopback exist, so
// no test can query the local network or reach a real hub.
'use strict';
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const timers = require('node:timers/promises');

if (process.argv[1]?.endsWith('server.js') && process.argv[1].includes('homebridge-ui')) {
  const scenario = () => JSON.parse(readFileSync(process.env.TEST_NETWORK));
  const real = globalThis.fetch;
  // Simulated shades travel about 60 times faster than real ones.
  const { setTimeout: wait } = timers;
  timers.setTimeout = (ms, ...rest) => wait(ms / 40, ...rest);
  globalThis.fetch = (url, options) => {
    const target = new URL(url);
    if (target.hostname !== '127.0.0.1') {
      const port = scenario().hosts?.[target.hostname];
      if (!port) return Promise.reject(new TypeError('fetch failed'));
      target.host = '127.0.0.1:' + port;
    }
    return real(target, options);
  };
  dgram.createSocket = () => {
    const socket = new EventEmitter();
    return Object.assign(socket, {
      bind: (_, ready) => setImmediate(ready), close() {},
      send() { for (const address of scenario().browse ?? []) socket.emit('message', Buffer.from('_powerview'), { address }); },
    });
  };
}
