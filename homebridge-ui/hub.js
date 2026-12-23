// Read-only access to a PowerView Gen 2 hub. Reading `scenes` lists them. Only
// a sceneId parameter would move shades, and nothing here ever sends one.
'use strict';
const dgram = require('node:dgram');
const { protocol } = require('../powerview.node');

const DEFAULT_HOST = 'powerview-hub.local';

class HubError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function address(value) {
  const host = String(value ?? '').trim().replace(/^http:\/\//i, '').replace(/\/$/, '');
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) || !URL.canParse('http://' + host)) throw new HubError('address');
  return host;
}

async function get(host, path, timeout) {
  let response;
  try {
    response = await fetch('http://' + host + '/api/' + path, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
  } catch { throw new HubError('unreachable'); }
  try {
    if (response.status === 200) return await response.json();
  } catch { /* Not a Gen 2 reply. */ }
  throw new HubError('unsupported');
}

function shadesOf(reply) {
  if (!Array.isArray(reply?.shadeData) || !Array.isArray(reply.shadeIds)) throw new HubError('unsupported');
  return reply.shadeData.map(({ id, name, type }) => {
    try {
      return { id, name: protocol('name', name), type: protocol('model', { model: type ?? 0, forced: 0 }) };
    } catch { throw new HubError('unsupported'); }
  });
}

// Everything the settings screen shows. The hub handles one request at a time.
async function read(host, timeout = 8000) {
  const shades = shadesOf(await get(host, 'shades', timeout));
  const scenes = await get(host, 'scenes', timeout);
  const members = await get(host, 'scenemembers', timeout);
  try {
    return { shades, scenes: protocol('discover', { scenes, members }) };
  } catch { throw new HubError('unsupported'); }
}

// Ask the network which devices offer PowerView and return their addresses.
function browse(wait = 1500) {
  const name = Buffer.concat(['_powerview', '_tcp', 'local'].map(part => Buffer.from([part.length, ...Buffer.from(part)])));
  const query = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), name, Buffer.from([0, 0, 12, 0x80, 1])]);
  return new Promise(resolve => {
    const found = new Set();
    const socket = dgram.createSocket('udp4');
    const finish = () => { try { socket.close(); } catch { /* Already closed. */ } resolve([...found]); };
    socket.on('error', finish);
    socket.on('message', (message, from) => { if (message.includes('_powerview')) found.add(from.address); });
    socket.bind(0, () => {
      socket.send(query, 5353, '224.0.0.251', () => {});
      setTimeout(finish, wait);
    });
  });
}

// Returns the address to save. The default name needs none.
async function find() {
  try {
    return { ...await read(DEFAULT_HOST), host: '' };
  } catch (error) { if (error.reason !== 'unreachable') throw error; }
  for (const host of await browse()) {
    try {
      return { ...await read(host), host };
    } catch { /* Another device may have answered. */ }
  }
  throw new HubError('missing');
}

module.exports = { address, find, HubError, read };
