// A simulated PowerView Gen 2 hub. Like the real one, it moves a shade when the
// shade is saved in a scene, and a new target only stops a moving motor.
'use strict';
const { createServer } = require('node:http');
const { once } = require('node:events');

const b64 = text => Buffer.from(text).toString('base64');
const TRAVEL = 400;
const rooms = [[101, 'Office'], [102, 'Den']];
const shades = [[11, 'Office Left', 1, 101], [12, 'Office Right', 1, 101], [21, 'Den North', 5, 102], [22, 'Den South', 5, 102],
  [23, 'Den Door', 1, 102], [31, 'Studio', 8]];
const scenes = [
  [1, 'Office Half', { 11: 32768, 12: 32768 }], [2, 'Office Open', { 11: 65535, 12: 65535 }], [3, 'Office Close', { 11: 0, 12: 0 }],
  [4, 'Den Open', { 21: 65535, 22: 65535, 23: 40000 }], [5, 'Den Close', { 21: 0, 22: 0, 23: 0 }],
  [6, 'Mixed', { 11: 65535, 12: 0 }], [7, 'Everything Down', { 11: 0, 12: 0, 21: 0, 22: 0, 23: 0, 31: 0 }],
];

class Motor {
  from = 0; to = 0; since = 0; stuck = false;
  get now() {
    const gone = (Date.now() - this.since) / TRAVEL * 65535;
    return Math.round(this.to > this.from ? Math.min(this.to, this.from + gone) : Math.max(this.to, this.from - gone));
  }
  place(raw) { this.from = this.to = raw; }
  move(raw) {
    const now = this.now;
    if (this.stuck) return;
    const turned = now !== this.to && Math.sign(raw - now) !== Math.sign(this.to - now);
    this.from = now;
    this.to = turned ? now : raw;
    this.since = Date.now();
  }
}

async function startHub() {
  const hub = { calls: [], missing: new Set(), override: undefined, pause: undefined, rooms, motors: new Map(shades.map(([id]) => [id, new Motor()])),
    // What the hub believes, which can lag behind the motor.
    known: new Map(shades.map(([id]) => [id, 0])), scenes: new Map(scenes.map(([id, name, members]) => [id, { name, members: { ...members } }])) };
  hub.place = (id, percent) => { const raw = Math.round(percent * 655.35); hub.motors.get(id).place(raw); hub.known.set(id, raw); };
  hub.position = id => Math.round(hub.motors.get(id).now / 655.35);
  let next = 500;
  const move = (id, raw) => { hub.motors.get(id).move(raw); hub.known.set(id, raw); };
  const at = raw => ({ posKind1: 1, position1: raw });
  const shadeRow = ([id, name, type, roomId]) => ({ id, name: b64(name), type, roomId, positions: at(hub.known.get(id)) });

  // Everything that changes the hub. Returns a status and a body.
  function change(method, url, body) {
    const [, kind, id] = url.pathname.match(/^\/api\/(\w+)(?:\/(\d+))?$/) ?? [];
    const scene = hub.scenes.get(Number(id));
    const name = body?.scene && Buffer.from(body.scene.name, 'base64').toString();
    if (method === 'POST' && kind === 'scenes' && hub.rooms.some(([room]) => room === body.scene.roomId)) {
      hub.scenes.set(++next, { name, members: {} });
      return [201, { scene: { id: next, ...body.scene } }];
    }
    if (method === 'PUT' && kind === 'scenes' && scene) { scene.name = name; return [200, { scene: { id: Number(id), ...body.scene } }]; }
    if (method === 'DELETE' && kind === 'scenes' && scene) { hub.scenes.delete(Number(id)); return [204]; }
    if (method === 'POST' && kind === 'scenemembers') {
      const { sceneId, shadeId, positions } = body.sceneMember;
      const { members } = hub.scenes.get(sceneId);
      const status = shadeId in members ? 200 : 201;
      members[shadeId] = positions.position1;
      move(shadeId, positions.position1);
      return [status, body];
    }
    if (method === 'DELETE' && kind === 'scenemembers') {
      const members = hub.scenes.get(Number(url.searchParams.get('sceneId')))?.members;
      if (!members || !delete members[url.searchParams.get('shadeId')]) return [404, {}];
      return [204];
    }
    if (method === 'PUT' && kind === 'shades') {
      move(Number(id), body.shade.positions.position1);
      return [200, { shade: { id: Number(id), positions: body.shade.positions } }];
    }
    return [404, {}];
  }

  const server = createServer(async (req, res) => {
    hub.calls.push(req.method + ' ' + req.url);
    const send = (body, status = 200, headers = {}) => { res.writeHead(status, headers); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    await hub.pause;
    // An override that returns false lets the hub answer as usual.
    if (hub.override && hub.override(req, send, body) !== false) return undefined;
    const url = new URL(req.url, 'http://hub');
    if (req.method !== 'GET') {
      const [status, reply] = change(req.method, url, body);
      return send(reply ?? '', status);
    }
    const one = shades.find(([id]) => req.url === `/api/shades/${id}?refresh=true`);
    if (one) {
      hub.known.set(one[0], hub.motors.get(one[0]).now);
      return send({ shade: { ...shadeRow(one), timedOut: false } });
    }
    const kept = [...hub.scenes].filter(([id]) => !hub.missing.has(id));
    const rows = {
      '/api/rooms': ['room', hub.rooms.map(([id, name]) => ({ id, name: b64(name) }))],
      '/api/shades': ['shade', shades.map(shadeRow)],
      '/api/scenes': ['scene', kept.map(([id, { name }]) => ({ id, name: b64(name) }))],
      '/api/scenemembers': ['sceneMember', kept.flatMap(([sceneId, { members }]) => Object.entries(members).map(([shadeId, raw]) => ({
        id: sceneId * 100 + Number(shadeId), sceneId, shadeId: Number(shadeId), positions: at(raw) })))],
    }[req.url];
    if (!rows) return send({}, 404);
    return send({ [rows[0] + 'Ids']: rows[1].map(row => row.id), [rows[0] + 'Data']: rows[1] });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  hub.port = server.address().port;
  hub.close = () => { server.closeAllConnections(); server.close(); };
  return hub;
}

module.exports = { startHub };
