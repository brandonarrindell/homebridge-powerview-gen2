'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const native = require(process.env.POWERVIEW_NATIVE || `../out/${process.platform}-${process.arch}`);
const call = native.protocol;

test('the native module exports an initializer and implements the protocol directly', () => {
  assert.equal(typeof native, 'function');
  assert.ok(require.resolve(process.env.POWERVIEW_NATIVE || `../out/${process.platform}-${process.arch}`).endsWith('.node'));
  assert.deepEqual(call('positions', { posKind1: 1, position1: 51 }), [{ kind: 1, raw: 51 }]);
});

test('a response larger than the input can grow the buffer without corrupting subsequent calls', () => {
  const name = 'Café 🪟 ' + '\u0001'.repeat(5000) + ' north';
  assert.equal(call('name', Buffer.from(name).toString('base64')), name);
  assert.equal(call('name', 'RXN0ZQ=='), 'Este');
});

test('repeated invalid payloads fail closed and subsequent commands remain independent', () => {
  for (let i = 0; i < 1000; i++) {
    assert.throws(() => call('positions', { posKind1: 1, position1: '0' }));
    assert.throws(() => call('missing', {}));
    assert.equal(call('raw', { model: 1, kind: 1, value: i % 101 }), Math.round((i % 101) * 65535 / 100));
  }
});

test('route construction safely preserves full integer IDs and both rail endpoints', () => {
  assert.deepEqual(call('request', { action: 'activate', id: Number.MAX_SAFE_INTEGER }),
    { path: 'scenes?sceneId=9007199254740991', body: null });
  for (const id of [0, NaN, '45', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => call('request', { action: 'activate', id }));
  }
  const axes = [{ kind: 1, raw: 65535 }, { kind: 2, raw: 0 }];
  assert.deepEqual(call('request', { action: 'move', id: 9, axes }), {
    path: 'shades/9', body: { shade: { positions: { posKind1: 1, position1: 65535, posKind2: 2, position2: 0 } } },
  });
});

test('a missing axis, mismatched motor, or radio timeout cannot acknowledge an individual move', () => {
  const reply = { id: 2, requested: [{ kind: 2, raw: 12 }], refresh: false,
    shade: { id: 2, positions: { posKind1: 1, position1: 13 } } };
  assert.throws(() => call('readback', reply));
  reply.shade.positions.posKind1 = 2;
  assert.deepEqual(call('readback', reply), [{ kind: 2, raw: 13 }]);
  reply.shade.id = 3;
  assert.throws(() => call('readback', reply));
  reply.shade.id = 2;
  reply.shade.timedOut = true;
  assert.throws(() => call('readback', reply));
});

test('invalid or orphaned scene members never produce a partial catalog', () => {
  const member = { id: 10, sceneId: 9, shadeId: 5, positions: { posKind1: 1, position1: 0 } };
  const data = { scenes: { sceneIds: [1], sceneData: [{ id: 1, name: 'U29s' }] },
    members: { sceneMemberIds: [10], sceneMemberData: [member] } };
  assert.throws(() => call('discover', data));
  member.sceneId = 1;
  assert.equal(call('discover', data)[0].name, 'Sol');
  data.members.sceneMemberIds.push(11);
  data.members.sceneMemberData.push({ ...member, id: 11 });
  assert.throws(() => call('discover', data));
});

test('position tolerance, ascent, descent and stopped directions are consistent', () => {
  const sample = { model: 1, axes: [{ kind: 1, raw: 32768 }], complete: true,
    previous: [{ kind: 1, value: 5 }], expected: [{ kind: 1, value: 51 }] };
  assert.deepEqual(call('report', sample), { values: [{ kind: 1, value: 50, direction: 1 }], matched: true });
  sample.previous[0].value = 50;
  sample.expected[0].value = 52;
  assert.deepEqual(call('report', sample), { values: [{ kind: 1, value: 50, direction: 2 }], matched: false });
  sample.previous[0].value = 99;
  assert.equal(call('report', sample).values[0].direction, 0);
});
