'use strict';
const assert = require('assert');
const { analyse, report } = require('../tools/car-test/trace');
const { RenderClient } = require('../js/mgu_render_client');

const sends = (...times) => times.map((us, i) => ({ step: 'send', n: i + 1, us }));
const trace = analyse([
    { step: 'frame-same', n: 2, us: 11000 },
    { step: 'draw-start', n: 4, us: 61000 },
    { step: 'draw-end', n: 4, us: 64000 },
], sends(0, 10000, 30000, 60000));
const steps = new Map(trace.steps);
assert.deepStrictEqual(steps.get('frame to next frame (send to send)'), [10, 20, 30]);
assert.deepStrictEqual(steps.get('draw'), [3]);
assert.ok(report(analyse([], sends(0, 1000000))).includes('(1.0 a second)'));
assert.ok(report(analyse([], sends(0, 0))).includes('(- a second)'));

// Drive the demo's game clock without a socket or a four-minute wait.
const interval = global.setInterval, connect = RenderClient.prototype.connect;
let tick, client;
try {
    global.setInterval = (fn, ms) => { if (ms < 1000) tick = fn; };
    RenderClient.prototype.connect = function () { client = this; };
    require('./pixel_client');
} finally {
    global.setInterval = interval;
    RenderClient.prototype.connect = connect;
}
const palettes = [];
client.palette = (id, rgb) => { if (id === 1) palettes.push(Buffer.from(rgb)); };
client.emit('ready', {}, { modes: ['embed'], embedBox: { x: 0, y: 0, w: 320, h: 200 } });
for (let i = 0; i < 256 * 35; i++) tick();
assert.strictEqual(palettes.length, 257);
const initial = palettes[0];
assert.deepStrictEqual(palettes[1], Buffer.concat([initial.subarray(3), initial.subarray(0, 3)]));
assert.deepStrictEqual(palettes[256], initial);
console.log('test_tools: trace timings and a full palette cycle passed');
