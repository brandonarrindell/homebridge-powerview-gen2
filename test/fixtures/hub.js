// A simulated PowerView Gen 2 hub that only answers reads.
'use strict';
const { createServer } = require('node:http');
const { once } = require('node:events');

const b64 = text => Buffer.from(text).toString('base64');
const shades = [[11, 'Office Left', 1], [12, 'Office Right', 1], [21, 'Den North', 5], [22, 'Den South', 5], [23, 'Den Door', 1], [31, 'Studio', 8]];
const scenes = [
  [1, 'Office Half', { 11: 32768, 12: 32768 }], [2, 'Office Open', { 11: 65535, 12: 65535 }], [3, 'Office Close', { 11: 0, 12: 0 }],
  [4, 'Den Open', { 21: 65535, 22: 65535, 23: 40000 }], [5, 'Den Close', { 21: 0, 22: 0, 23: 0 }],
  [6, 'Mixed', { 11: 65535, 12: 0 }], [7, 'Everything Down', { 11: 0, 12: 0, 21: 0, 22: 0, 23: 0, 31: 0 }],
];

async function startHub() {
  const hub = { calls: [], missing: new Set(), override: undefined };
  const server = createServer((req, res) => {
    hub.calls.push(req.method + ' ' + req.url);
    const send = (body, status = 200, headers = {}) => { res.writeHead(status, headers); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (hub.override) return hub.override(req, send);
    const kept = scenes.filter(([id]) => !hub.missing.has(id));
    const rows = {
      '/api/shades': ['shade', shades.map(([id, name, type]) => ({ id, name: b64(name), type, positions: { posKind1: 1, position1: 0 } }))],
      '/api/scenes': ['scene', kept.map(([id, name]) => ({ id, name: b64(name) }))],
      '/api/scenemembers': ['sceneMember', kept.flatMap(([sceneId, , members]) => Object.entries(members).map(([shadeId, position1]) => ({
        id: sceneId * 100 + Number(shadeId), sceneId, shadeId: Number(shadeId), positions: { posKind1: 1, position1 } })))],
    }[req.url];
    if (!rows) return send({}, 404);
    send({ [rows[0] + 'Ids']: rows[1].map(row => row.id), [rows[0] + 'Data']: rows[1] });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  hub.port = server.address().port;
  hub.close = () => { server.closeAllConnections(); server.close(); };
  return hub;
}

module.exports = { startHub };
