'use strict';
const cp = require('child_process');
const path = require('path');
const { RenderClient } = require('../lib/mgu_render_client.js');
const kit = require('../src/kit_record.js');
const { placement } = require('../src/store_frame.js');

const RENDER = path.resolve(__dirname, '../../../native/mgu-render');
const UNITS = [{ name: 'id7', w: 1796, h: 632 }, { name: 'id8', w: 2880, h: 764 }];

async function session(file, unit, send) {
    const gpu = new RenderClient('robertn_store', { warn() {}, info() {} }, { file, kit, mode: 'embed' });
    try {
        await new Promise((resolve) => {
            gpu.once('ready', resolve);
            gpu.connect();
        });
        const p = placement(unit.w, unit.h);
        gpu.place({ x: 0, y: 0, w: unit.w, h: unit.h, scale: p.scale, ox: p.ox, oy: p.oy });
        send(gpu, p);
    } finally {
        gpu.close();
    }
}

function replay(out, jobs) {
    const script = 'for job do build/host/mgu-render --replay "/out/$job.bin" --out "/out/$job.pam" || exit 1; done';
    const r = cp.spawnSync('docker', ['run', '--rm', '-v', `${RENDER}:/w`, '-v', `${out}:/out`, '-w', '/w', '-u',
        `${process.getuid()}:${process.getgid()}`, 'mgu-render-test', 'sh', '-c', script, 'replay', ...jobs], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) {
        throw r.error || new Error('mgu-render --replay failed');
    }
}

module.exports = { UNITS, session, replay };
