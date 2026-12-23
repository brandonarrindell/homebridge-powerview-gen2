// Talks to a PowerView Gen 2 hub for the settings screen. Requesting `scenes`
// with a sceneId would run that scene. Nothing here ever does.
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

// The hub handles one request at a time.
let last = Promise.resolve();
function send(host, method, path, body, timeout = 10000) {
  const options = { method, redirect: 'error' };
  if (body) Object.assign(options, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const result = last.then(() => fetch('http://' + host + '/api/' + path, { ...options, signal: AbortSignal.timeout(timeout) }))
    .then(async response => ({ status: response.status, text: await response.text() }))
    .catch(() => { throw new HubError('unreachable'); });
  last = result.catch(() => {});
  return result;
}

async function get(host, path, timeout) {
  const { status, text } = await send(host, 'GET', path, undefined, timeout);
  try {
    if (status === 200) return JSON.parse(text);
  } catch { /* Not a Gen 2 reply. */ }
  throw new HubError('unsupported');
}

const percent = raw => Math.round(raw * 100 / 65535);

function shadesOf(reply) {
  if (!Array.isArray(reply?.shadeData) || !Array.isArray(reply.shadeIds)) throw new HubError('unsupported');
  return reply.shadeData.map(({ id, name, type, roomId, positions }) => {
    try {
      const lift = positions?.posKind1 === 1 && Number.isInteger(positions.position1) ? percent(positions.position1) : undefined;
      return { id, name: protocol('name', name), type: protocol('model', { model: type ?? 0, forced: 0 }), roomId, position: lift };
    } catch { throw new HubError('unsupported'); }
  });
}

async function roomsOf(host, timeout) {
  try {
    return (await get(host, 'rooms', timeout)).roomData.map(({ id, name }) => ({ id, name: protocol('name', name) }));
  } catch (error) {
    // Rooms only group the list. Setup still works without them.
    if (error.reason === 'unreachable') throw error;
    return [];
  }
}

async function read(host, timeout = 8000) {
  const shades = shadesOf(await get(host, 'shades', timeout));
  const scenes = await get(host, 'scenes', timeout);
  const members = await get(host, 'scenemembers', timeout);
  const rooms = await roomsOf(host, timeout);
  try {
    return { shades, rooms, scenes: protocol('discover', { scenes, members }) };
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

// Saving a shade in a scene waits for its radio, which can be slow.
async function write(host, method, path, body, accepted) {
  const { status, text } = await send(host, method, path, body, 20000);
  if (!accepted.includes(status)) throw new HubError('write');
  try { return text ? JSON.parse(text) : undefined; } catch { throw new HubError('write'); }
}

const sceneBody = (name, roomId) => ({ scene: { roomId, name: Buffer.from(name).toString('base64'), colorId: 0, iconId: 0 } });
const lift = raw => ({ posKind1: 1, position1: raw });

async function createScene(host, name, roomId) {
  const id = (await write(host, 'POST', 'scenes', sceneBody(name, roomId), [200, 201]))?.scene?.id;
  if (!Number.isSafeInteger(id) || id <= 0) throw new HubError('write');
  return id;
}

const renameScene = (host, id, name, roomId) => write(host, 'PUT', 'scenes/' + id, sceneBody(name, roomId), [200]);
const deleteScene = (host, id) => write(host, 'DELETE', 'scenes/' + id, undefined, [200, 204, 404]);
const removeShade = (host, sceneId, shadeId) =>
  write(host, 'DELETE', `scenemembers?sceneId=${sceneId}&shadeId=${shadeId}`, undefined, [200, 204, 404]);

// Adds a shade or changes its position. The hub also moves the shade there.
const setShade = (host, sceneId, shadeId, raw) =>
  write(host, 'POST', 'scenemembers', { sceneMember: { sceneId, shadeId, positions: lift(raw) } }, [200, 201]);

const moveShade = (host, id, position) =>
  write(host, 'PUT', 'shades/' + id, { shade: { positions: lift(rawOf(position)) } }, [200]);

const rawOf = position => protocol('raw', { model: 1, kind: 1, value: position });

// Ask the motor itself. Returns nothing when it did not answer.
async function positionOf(host, id) {
  try {
    const { shade } = await get(host, `shades/${id}?refresh=true`, 15000);
    if (shade?.id === id && shade.timedOut === false && shade.positions?.posKind1 === 1) return percent(shade.positions.position1);
  } catch { /* Try again later. */ }
}

module.exports = { address, createScene, DEFAULT_HOST, deleteScene, find, HubError, moveShade, percent, positionOf, rawOf, read,
  removeShade, renameScene, setShade };
