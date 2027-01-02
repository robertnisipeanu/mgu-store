'use strict';
/**
 * mgu_render_client.js - an app's connection to mgu-render (PROTOCOL.md), the native dialect
 * (mgu-render/1). Node 8; needs only net, fs and events.
 *
 *   // RenderClient: this module's; kit (optional): a kit's record.js. No literal require
 *   // names here: the OAP linker (tools/oap_link.js) reads them as the module's own.
 *   const gpu = new RenderClient('my_app', log, { kit });
 *   gpu.on('ready', (screen, info) => {
 *       gpu.mode(info.modes.indexOf('embed') >= 0 ? 'embed' : 'layer');
 *       const box = gpu.mode() === 'embed' ? info.embedBox : info.appArea;
 *       gpu.place({ x: box.x, y: box.y, w: box.w, h: box.h, scale: 1, ox: 0, oy: 0 });
 *   });
 *   gpu.on('tick', () => gpu.frame(recorder));        // or gpu.frameWords(Uint32Array of draw ops)
 *   gpu.show(true);
 *
 * Modes: 'layer' (own layer over the HMI, placed in screen pixels) or 'embed' (inside the app's HMI page; placement
 * x, y are the box's, w, h its size). The app picks one; info.modes lists what the renderer offers now.
 *
 * Embed layouts: the page template the app's HMI page (its RHMI state) names, LAYOUTS[layout].widget, and the box
 * it has: 'page' (the HMI's regular app page, info.embedBox; every app's unless it asks for another), 'wide' (the
 * same page with the box the whole width, the HMI's back arrow over its left edge), 'wide-noback' (a full-screen
 * page, the box the whole width, no back arrow) and 'wide-noback-tall' (that page with the box 12 rows taller, from
 * the title bar's bottom edge: the HMI's tab under its Home icon over the box's top-left corner).
 * mode('embed', layout) asks for one; info.layouts lists those offered
 * now, info.boxes each one's box. A layout not offered is never asked for (in another layout's box the app's page
 * stays black). Until the app picks a mode offered (in its `ready` handler; layer is the fallback, as its page stays
 * the one it names), nothing of its earlier connection is sent again, and nothing is shown.
 *
 * Pixel apps (a game, a software-drawn canvas; kept and sent again after a reconnect or a new size): pixmap(id, w, h, 'index8' | 'rgba' | 'rgbx', 'nearest' |
 * 'linear'), then pixels(id, rects, data) for the regions that changed, palette(id, rgb768) for INDEX8,
 * and draw it with an IMAGE op (x y w h r id) in each frame - imageOp() builds one.
 *
 * Video (info.video; kept and sent again like pixmaps): video(id, '/dev/shm/mgu-video-<name>') names the frame file
 * a player writes (PROTOCOL.md, "Video"), a VIDEO op in each frame (videoOp()) shows its newest frame there; each new
 * frame draws the app's last frame again, but the app still sends at least one message a second while shown (an app
 * silent for 3 s is hidden). video(id, null) forgets it. Frames are I420, or NV12 where info.videoNv12 says the renderer
 * reads it (the file header's format word).
 *
 * Events: ready (screen, info), tick (n, ms), touch (phase, x, y), finger (phase, id, x, y), closed, state ({ mode, onScreen,
 * front, layout }), ccu ({ seq, knob, press, tilt, raw }), picture (id, w, h), stats, close. With `kit` (idrive7-apps / IterioDev
 * record.js), frame(recorder) uploads the fonts, ramps, layers and pictures a recording uses once per
 * connection; least-recently-used pictures are dropped to stay in the renderer's limits.
 *
 * Compressed uploads (info.packed): a kit picture with `png` (the file's bytes, let go once sent) or `file` (read
 * when sent) and `max` instead of `data` goes as the PNG file, which the renderer decodes and scales down to fit max
 * px; `picture` (id, w, h) answers it, w and h 0 when the file made no picture. An atlas with `packed()` (its alpha
 * bytes as one zlib stream, or null) goes compressed. Without info.packed such a picture draws nothing.
 *
 * From IterioDev's kit renderd.js (idrive7-apps kit/runtime/renderd.js, MIT, Copyright (c) 2026
 * cauliflowermossgrape, with IterioDev's touch and pictures).
 */
const net = require('net');
const fs = require('fs');
const EventEmitter = require('events');

// mgu-render's own socket, then the community renderers' one: an mgu-render before 0.2.0, or one still running on
// the socket unit it started with, listens only there (a renderer that is not mgu-render answers READY alone)
const SOCKETS = process.env.MGU_RENDERD_SOCKET ? [process.env.MGU_RENDERD_SOCKET] :
    ['/run/mgu-render/render.sock', '/run/mgu-renderd/renderd.sock'];
const M = { HELLO: 1, PLACE: 2, SHOW: 3, ATLAS: 4, RAMP: 5, LAYER: 6, FRAME: 7, DROP_LAYER: 8, CLAIM: 9, IMAGE: 10, DROP_IMAGE: 11, FPS: 12,
    VIDEO: 13, DROP_VIDEO: 14 };
const X = { MODE: 0x4d520001, GRAB: 0x4d520002, PIXMAP: 0x4d520003, PIXELS: 0x4d520004, PALETTE: 0x4d520005, FINGERS: 0x4d520006,
    PNG: 0x4d520007, ATLAS_Z: 0x4d520008, READY: 0x4d520101, STATE: 0x4d520102, CCU: 0x4d520103, FINGER: 0x4d520104,
    PICTURE: 0x4d520105 };
const E = { READY: 101, TICK: 102, ERROR: 103, STATS: 104, TOUCH: 105, CLOSED: 106 };
const MODES = { layer: 1, embed: 2 };
const MODE_NAMES = [null, 'layer', 'embed'];
// Embed layouts (X_MODE's second word) and the page template (widget) the app's RHMI state names for each
const LAYOUTS = {
    page: { id: 0, widget: 'LT_State_A4A_WelcomeApp' },
    wide: { id: 1, widget: 'LT_State_A4A_StockExchange' },
    'wide-noback': { id: 2, widget: 'LT_State_A4A_NewsDetailsPlayer' },
    'wide-noback-tall': { id: 3, widget: 'LT_State_A4A_WeatherOverviewPlayer' },
};
const LAYOUT_NAMES = Object.keys(LAYOUTS).sort((a, b) => LAYOUTS[a].id - LAYOUTS[b].id);
const FORMATS = { rgba: 1, rgbx: 2, index8: 3 };
const CAPS = { touch: 1, controller: 2, frontGate: 4, pixmap: 8, video: 16, zeroCopy: 32, fingers: 64, controllerHold: 128,
    videoNv12: 256, packed: 512 };
// X_GRAB's hold: the parts of the controller the HMI doesn't get while the app grabs it (none named: all three)
const HOLD = { knob: 1, press: 2, tilt: 4 };
const PHASES = [null, 'down', 'move', 'up', 'cancel'];
const IMG_MAX = 64, IMG_BYTES = 32 << 20;
const OP_IMAGE = 18, OP_VIDEO = 19;

const PAD = [null, Buffer.alloc(1), Buffer.alloc(2), Buffer.alloc(3)];
function msg(type, payload) {
    const len = payload ? payload.length : 0;
    const pad = (4 - (len & 3)) & 3;
    const b = Buffer.allocUnsafe(8 + len + pad);
    b.writeUInt32LE(type, 0); b.writeUInt32LE(len + pad, 4);
    if (len) payload.copy(b, 8);
    for (let i = 0; i < pad; i++) b[8 + len + i] = 0;
    return b;
}
function words(u32) { return Buffer.from(u32.buffer, u32.byteOffset, u32.byteLength); }
function u32msg(type, arr) { return msg(type, words(new Uint32Array(arr))); }
function premultiply(d) {
    const b = Buffer.allocUnsafe(d.length);
    for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (a === 255) {
            b[i] = d[i]; b[i + 1] = d[i + 1]; b[i + 2] = d[i + 2]; b[i + 3] = 255;
        } else if (a === 0) {
            b[i] = 0; b[i + 1] = 0; b[i + 2] = 0; b[i + 3] = 0;
        } else {
            b[i] = (d[i] * a + 127) / 255; b[i + 1] = (d[i + 1] * a + 127) / 255; b[i + 2] = (d[i + 2] * a + 127) / 255; b[i + 3] = a;
        }
    }
    return b;
}
function rect(b, at) { return { x: b.readInt32LE(at), y: b.readInt32LE(at + 4), w: b.readInt32LE(at + 8), h: b.readInt32LE(at + 12) }; }

/** The words of one IMAGE op: picture or pixmap `id` over x, y, w, h (logical px), corner radius r. */
function imageOp(id, x, y, w, h, r) {
    const f = new Float32Array([x, y, w, h, r || 0]);
    const u = new Uint32Array(7);
    u[0] = OP_IMAGE; u.set(new Uint32Array(f.buffer), 1); u[6] = id;
    return u;
}
/** The words of one VIDEO op: video `id`'s newest frame fitted into x, y, w, h (aspect kept, centred), corner radius r. */
function videoOp(id, x, y, w, h, r) {
    const u = imageOp(id, x, y, w, h, r);
    u[0] = OP_VIDEO;
    return u;
}

class RenderClient extends EventEmitter {
    constructor(appId, log, opts) {
        super();
        this.appId = appId;
        this.log = log || console;
        this.opts = opts || {};
        this.kit = this.opts.kit || null;
        this.sock = null;
        this.connected = false;
        this.ready = false;
        this.native = false;          // the renderer speaks mgu-render/1 (X_READY came)
        this.info = null;
        this.screen = { w: 1920, h: 720 };
        this.placement = null;
        this.visible = false;
        this.wantMode = this.opts.mode === undefined ? 'layer' : this.opts.mode;
        this.wantLayout = this.opts.layout || 'page';
        if (!LAYOUTS[this.wantLayout]) throw new Error(`layout: ${LAYOUT_NAMES.join(', ')}`);
        this.held = false;            // the mode asked for is not offered on this connection: nothing sent again yet
        this.claims = [];
        this.grabbing = false;
        this.wantFingers = false;     // every finger as `finger` events (X_FINGERS)
        this.maxFps = null;           // fps(): the frame cap, sent again after a reconnect
        this.inbuf = Buffer.alloc(0);
        this.sent = { atlas: new Set(), ramp: new Set(), layer: new Set(), image: new Map() };
        this.imageBytes = 0;
        this.useSeq = 0;
        this.pixmaps = new Map();     // id -> { w, h, format, filter, palette, last }
        this.videos = new Map();      // id -> frame file
        this.waiting = false;
        this.retry = null;
        this.closed = false;
        this.fd = null;               // file sink (opts.file): every message, for mgu-render --replay
    }

    static available(path) {
        return (path ? [path] : SOCKETS).some((p) => { try { return fs.statSync(p).isSocket(); } catch (e) { return false; } });
    }

    connect(at) {
        const hello = msg(M.HELLO, Buffer.concat([Buffer.from(this.appId), Buffer.from([0]), Buffer.from('proto=mgu-render/1')]));
        if (this.opts.file) {
            this.fd = fs.openSync(this.opts.file, 'w');
            this.connected = this.ready = this.native = true;
            this._write(hello);
            if (this.wantMode) this._write(u32msg(X.MODE, this._modeWords()));
            setImmediate(() => this.emit('ready', this.screen, null));
            return this;
        }
        const paths = this.opts.socket ? [this.opts.socket] : SOCKETS, i = at || 0;
        let next = false;           // this path has no renderer: the next one is tried at once
        const s = net.createConnection(paths[i]);
        this.sock = s;
        s.on('connect', () => {
            this.connected = true;
            this.inbuf = Buffer.alloc(0);
            this._reset();
            s.setNoDelay(true);
            this._write(hello);
        });
        s.on('data', (d) => this._data(d));
        s.on('error', (e) => {
            if (!this.connected && i + 1 < paths.length) { next = true; return; }
            if (!this.errLogged) { this.errLogged = true; this.log.warn('mgu-render: ' + e.message); }
        });
        s.on('close', () => {
            const was = this.ready;
            this.connected = this.ready = this.native = false; this.sock = null; this.waiting = false;
            if (was) { this.log.warn('mgu-render: connection closed'); this.emit('close'); }
            if (this.closed) return;
            if (next) this.connect(i + 1);
            else this.retry = setTimeout(() => { this.retry = null; this.connect(); }, 3000);
        });
        return this;
    }
    close() {
        this.closed = true;
        if (this.retry) clearTimeout(this.retry);
        if (this.grabTimer) clearInterval(this.grabTimer);
        if (this.sock) this.sock.destroy();
        if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    }
    _reset() {
        this.sent.atlas.clear(); this.sent.ramp.clear(); this.sent.layer.clear(); this.sent.image.clear();
        this.imageBytes = 0; this.waiting = false;
    }
    _write(b) {
        if (this.fd !== null) { fs.writeSync(this.fd, b); return true; }
        return this.sock && this.connected ? this.sock.write(b) : false;
    }
    _send(type, parts) {
        let len = 0;
        for (let i = 0; i < parts.length; i++) len += parts[i].length;
        const pad = (4 - (len & 3)) & 3;
        const head = Buffer.allocUnsafe(8);
        head.writeUInt32LE(type, 0); head.writeUInt32LE(len + pad, 4);
        if (this.fd !== null) {
            fs.writeSync(this.fd, head);
            for (let i = 0; i < parts.length; i++) if (parts[i].length) fs.writeSync(this.fd, parts[i]);
            if (pad) fs.writeSync(this.fd, PAD[pad]);
            return true;
        }
        if (!this.sock || !this.connected) return false;
        this.sock.cork();
        let ok = this.sock.write(head);
        for (let i = 0; i < parts.length; i++) if (parts[i].length) ok = this.sock.write(parts[i]);
        if (pad) ok = this.sock.write(PAD[pad]);
        this.sock.uncork();
        return ok;
    }

    _data(d) {
        this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, d]) : d;
        while (this.inbuf.length >= 8) {
            const type = this.inbuf.readUInt32LE(0), len = this.inbuf.readUInt32LE(4);
            if (this.inbuf.length < 8 + len) break;
            const p = this.inbuf.slice(8, 8 + len);
            this.inbuf = this.inbuf.slice(8 + len);
            this._event(type, p);
        }
    }
    _event(type, p) {
        if (type === X.READY && p.length >= 52) {
            const modes = [], caps = p.readUInt32LE(8), layouts = [], boxes = {};
            if (p.readUInt32LE(4) & 1) modes.push('layer');
            if (p.readUInt32LE(4) & 2) {
                modes.push('embed');
                // a renderer without wide layouts sends 13 words: the page layout alone; one without wide-noback-tall
                // 22, the layouts in word 13. Word 22 has them all, its boxes follow.
                const offered = p.length >= 108 ? p.readUInt32LE(88) : p.length >= 88 ? p.readUInt32LE(52) : 1;
                LAYOUT_NAMES.forEach((name, i) => {
                    if (!(offered & (1 << i))) return;
                    layouts.push(name);
                    boxes[name] = i === 0 ? rect(p, 12) : i < 3 ? rect(p, 56 + (i - 1) * 16) : rect(p, 92 + (i - 3) * 16);
                });
            }
            this.native = true;
            this.info = {
                version: p.readUInt32LE(0), modes, layouts, boxes, embedBox: rect(p, 12), appArea: rect(p, 28),
                pixmapSide: p.readUInt32LE(44), refreshMhz: p.readUInt32LE(48),
                touch: !!(caps & CAPS.touch), controller: !!(caps & CAPS.controller),
                frontGate: !!(caps & CAPS.frontGate), pixmap: !!(caps & CAPS.pixmap), video: !!(caps & CAPS.video),
                zeroCopy: !!(caps & CAPS.zeroCopy), fingers: !!(caps & CAPS.fingers), controllerHold: !!(caps & CAPS.controllerHold),
                videoNv12: !!(caps & CAPS.videoNv12), packed: !!(caps & CAPS.packed),
            };
        } else if (type === E.READY) {
            this.ready = true; this.errLogged = false;
            this.screen = { w: p.readUInt32LE(4), h: p.readUInt32LE(8) };
            if (!this.native) {
                this.log.warn('mgu-render: the renderer does not speak mgu-render/1');
                this.info = null;
            } else {
                this.held = false;
                this._sendMode(false);
            }
            this.emit('ready', this.screen, this.info);
        } else if (type === E.TOUCH) {
            if (PHASES[p.readUInt32LE(0)]) this.emit('touch', PHASES[p.readUInt32LE(0)], p.readFloatLE(4), p.readFloatLE(8));
        } else if (type === X.FINGER && p.length >= 16) {
            if (PHASES[p.readUInt32LE(0)]) this.emit('finger', PHASES[p.readUInt32LE(0)], p.readUInt32LE(4), p.readFloatLE(8), p.readFloatLE(12));
        } else if (type === E.CLOSED) {
            this.visible = false;
            this.emit('closed');
        } else if (type === X.STATE) {
            const mode = MODE_NAMES[p.readUInt32LE(0)];
            // a renderer without wide layouts sends 3 words: embed is the page layout
            const layout = mode !== 'embed' ? null : p.length >= 16 ? LAYOUT_NAMES[p.readUInt32LE(12)] || null : 'page';
            this.emit('state', { mode, onScreen: !!p.readUInt32LE(4), front: !!p.readUInt32LE(8), layout });
        } else if (type === X.PICTURE && p.length >= 12) {
            this.emit('picture', p.readUInt32LE(0), p.readUInt32LE(4), p.readUInt32LE(8));
        } else if (type === X.CCU && p.length >= 5) {
            this.emit('ccu', { seq: p[0], knob: p.readUInt16BE(1), press: p[3], tilt: p[4], raw: Buffer.from(p) });
        } else if (type === E.TICK) {
            this.waiting = false;
            this.emit('tick', p.readUInt32LE(0), p.readUInt32LE(4));
        } else if (type === E.STATS) {
            this.stats = { fps: p.readUInt32LE(0), avgUs: p.readUInt32LE(4), maxUs: p.readUInt32LE(8),
                zeroCopy: p.length >= 16 && !!(p.readUInt32LE(12) & 1) };
            this.emit('stats', this.stats);
        } else if (type === E.ERROR) {
            this.log.warn('mgu-render error: ' + p.toString());
            this.emit('renderer-error', p.toString());
        }
    }

    /**
     * 'layer' or 'embed' (or no argument: the mode asked for); embed in `layout` (LAYOUTS; default: the
     * constructor's opts.layout, else 'page'), the one the app's HMI page names. Asking for an unavailable
     * layout hides the app until it picks an offered mode.
     */
    mode(m, layout) {
        if (m === undefined) return this.wantMode;
        if (!MODES[m]) throw new Error('mode: layer or embed');
        layout = m !== 'embed' ? 'page' : layout !== undefined ? layout : this.opts.layout || 'page';
        if (!LAYOUTS[layout]) throw new Error(`layout: ${LAYOUT_NAMES.join(', ')}`);
        if (m === this.wantMode && layout === this.wantLayout) return m;
        this.wantMode = m;
        this.wantLayout = layout;
        if (this.ready && this.native) this._sendMode(!this.held);
        return m;
    }
    /** The embed layout asked for ('page' in layer mode). */
    layout() { return this.wantMode === 'embed' ? this.wantLayout : 'page'; }
    _modeWords() {
        const L = LAYOUTS[this.wantLayout].id;
        return this.wantMode === 'embed' && L ? [MODES.embed, L] : [MODES[this.wantMode]];
    }
    /* A fresh connection has nothing to hide. On a live switch keep the requested state for the fallback. */
    _sendMode(live) {
        if (this.wantMode === 'embed' && this.info && this.info.layouts.indexOf(this.wantLayout) < 0) {
            if (live) {
                if (this.visible) this._write(u32msg(M.SHOW, [0]));
                if (this.claims.length) this._write(u32msg(M.CLAIM, [0]));
                if (this.grabbing) this._write(this._grabMsg(0));
                if (this.wantFingers) this._write(u32msg(X.FINGERS, [0]));
            }
            if (!this.held) this.log.warn(`mgu-render: the ${this.wantLayout} layout is not offered; nothing shown until a mode offered is asked for`);
            this.held = true;
            return;
        }
        this.held = false;
        if (this.wantMode) this._write(u32msg(X.MODE, this._modeWords()));
        if (!live) this._resend();
    }
    /* connected to a renderer that speaks mgu-render/1, in a mode it offers */
    _live() { return this.ready && this.native && !this.held; }
    /* what the renderer holds of the app, sent again (a new connection, or the first mode offered on it) */
    _resend() {
        if (this.placement) this._sendPlace();
        this._sendPixmaps();
        this._sendVideos();
        if (this.claims.length) this._sendClaim();
        if (this.visible) this._write(u32msg(M.SHOW, [1]));
        if (this.grabbing) this._write(this._grabMsg(1));
        if (this.wantFingers) this._write(u32msg(X.FINGERS, [1]));
        if (this.maxFps !== null) this._write(u32msg(M.FPS, [this.maxFps]));
    }

    place(pl) {
        const resize = !this.placement || pl.w !== this.placement.w || pl.h !== this.placement.h;
        if (this.placement && !resize && ['x', 'y', 'scale', 'ox', 'oy'].every((k) => pl[k] === this.placement[k])) return;
        const scaleChanged = this.placement && this.placement.scale !== pl.scale;
        this.placement = Object.assign({}, pl);
        if (resize || scaleChanged) this._reset();
        if (!this._live()) return;
        this._sendPlace();
        if (resize) { this._sendPixmaps(); this._sendVideos(); }      // the renderer dropped them with the old size
    }
    _sendPlace() {
        const p = this.placement, b = Buffer.alloc(28);
        b.writeInt32LE(p.x | 0, 0); b.writeInt32LE(p.y | 0, 4); b.writeInt32LE(p.w | 0, 8); b.writeInt32LE(p.h | 0, 12);
        b.writeFloatLE(p.scale || 1, 16); b.writeFloatLE(p.ox || 0, 20); b.writeFloatLE(p.oy || 0, 24);
        this._write(msg(M.PLACE, b));
    }
    show(on) {
        on = !!on;
        if (on === this.visible) return;
        this.visible = on;
        if (this._live()) this._write(u32msg(M.SHOW, [on ? 1 : 0]));
    }
    /** At most n frames a second (0 = no cap): a faster frame waits, TICK comes at that rate. */
    fps(n) {
        this.maxFps = Math.max(0, Math.min(1000, n | 0));
        if (this._live()) this._write(u32msg(M.FPS, [this.maxFps]));
    }
    /** Touch areas, logical px ([] = none): while shown, touch there is this app's. */
    claim(rects) {
        this.claims = (rects || []).slice(0, 16);
        if (this._live()) this._sendClaim();
    }
    _sendClaim() {
        const b = Buffer.alloc(4 + this.claims.length * 16);
        b.writeUInt32LE(this.claims.length, 0);
        this.claims.forEach((r, i) => [r.x, r.y, r.w, r.h].forEach((v, k) => b.writeFloatLE(v, 4 + i * 16 + k * 4)));
        this._write(msg(M.CLAIM, b));
    }
    /** Every finger (info.fingers): `finger` (phase, id, x, y) events for each finger of a gesture in the claims,
     *  instead of `touch` for the first one only. */
    fingers(on) {
        this.wantFingers = !!on;
        if (this._live()) this._write(u32msg(X.FINGERS, [on ? 1 : 0]));
    }
    /**
     * The iDrive controller to this app while it is shown (needs the HMI's controller gate: info.controller).
     * hold: the part or parts the HMI doesn't get meanwhile, 'knob', 'press', 'tilt' (a string or an array; any other
     * name throws); none named, all three. Only where info.controllerHold: elsewhere all three are held.
     */
    grab(on, hold) {
        on = !!on;
        let mask = 0;
        for (const part of hold == null ? [] : [].concat(hold)) {
            if (!Object.prototype.hasOwnProperty.call(HOLD, part)) throw new TypeError(`grab: no controller part '${part}'`);
            mask |= HOLD[part];
        }
        if (on === this.grabbing && mask === (this.holdMask || 0)) return;
        this.grabbing = on;
        this.holdMask = mask;
        if (this.grabTimer) { clearInterval(this.grabTimer); this.grabTimer = null; }
        if (on) this.grabTimer = setInterval(() => { if (this._live()) this._write(this._grabMsg(1)); }, 500);
        if (this._live()) this._write(this._grabMsg(on ? 1 : 0));
    }
    _grabMsg(on) { return u32msg(X.GRAB, on && this.holdMask ? [1, this.holdMask] : [on]); }
    /** Says the app is running, without a frame: an app shown sends something at least once a second, since one
     *  silent for 3 s is taken for hung and hidden. It is GRAB as it stands, which every mgu-render takes as no
     *  change and no answer to input. */
    alive() {
        if (this._live()) this._write(this._grabMsg(this.grabbing ? 1 : 0));
    }

    /* ---- pixel images ---- */
    pixmap(id, w, h, format, filter) {
        const pm = { w, h, format: FORMATS[format || 'rgba'], filter: filter === 'linear' ? 1 : 0, palette: null };
        if (!pm.format) throw new Error('pixmap format: rgba, rgbx or index8');
        this.pixmaps.set(id, pm);
        if (this._live()) this._sendPixmap(id, pm);
    }
    _sendPixmaps() { this.pixmaps.forEach((pm, id) => this._sendPixmap(id, pm)); }
    _sendPixmap(id, pm) {
        this._write(u32msg(X.PIXMAP, [id, pm.w, pm.h, pm.format, pm.filter]));
        if (pm.palette) this._send(X.PALETTE, [words(new Uint32Array([id])), pm.palette]);
        if (pm.last) this.pixels(id, [{ x: 0, y: 0, w: pm.w, h: pm.h }], pm.last);
    }
    /**
     * Regions of pixmap id: rects [{ x, y, w, h }], data = the whole picture (w*h*bpp, rows top-down)
     * from which the rects are cut. Returns false when not connected.
     */
    pixels(id, rects, data) {
        const pm = this.pixmaps.get(id);
        if (!pm) throw new Error('pixels: no pixmap ' + id);
        pm.last = data;
        if (!this._live()) return false;
        const bpp = pm.format === FORMATS.index8 ? 1 : 4;
        const rs = rects.slice(0, 64), parts = [];
        const head = new Uint32Array(2 + rs.length * 4);
        head[0] = id; head[1] = rs.length;
        parts.push(words(head));
        rs.forEach((r, i) => {
            head.set([r.x, r.y, r.w, r.h], 2 + i * 4);
            for (let y = 0; y < r.h; y++) {
                const at = ((r.y + y) * pm.w + r.x) * bpp;
                parts.push(Buffer.from(data.buffer, data.byteOffset + at, r.w * bpp));
            }
        });
        return this._send(X.PIXELS, parts);
    }
    /** INDEX8 colours: 768 bytes RGB. */
    palette(id, rgb) {
        const pm = this.pixmaps.get(id);
        if (!pm) throw new Error('palette: no pixmap ' + id);
        pm.palette = Buffer.from(rgb.buffer ? Buffer.from(rgb.buffer, rgb.byteOffset, 768) : rgb);
        if (this._live()) this._send(X.PALETTE, [words(new Uint32Array([id])), pm.palette]);
    }

    /* ---- videos ---- */
    /** Video id's frames come from `file` (/dev/shm/mgu-video-<name>); null forgets it. */
    video(id, file) {
        if (!file) {
            if (this.videos.delete(id) && this._live()) this._write(u32msg(M.DROP_VIDEO, [id]));
            return;
        }
        this.videos.set(id, file);
        if (this._live()) this._sendVideo(id, file);
    }
    _sendVideos() { this.videos.forEach((file, id) => this._sendVideo(id, file)); }
    _sendVideo(id, file) { this._send(M.VIDEO, [words(new Uint32Array([id])), Buffer.from(file)]); }

    /* ---- kit resources (record.js) ---- */
    _ensureAtlas(id) {
        if (this.sent.atlas.has(id)) return;
        const f = this.kit.atlasById(id);
        if (!f) return;
        const head = Buffer.allocUnsafe(12);
        head.writeUInt32LE(id, 0); head.writeUInt32LE(f.atlasW, 4); head.writeUInt32LE(f.atlasH, 8);
        const z = this.native && this.info && this.info.packed && typeof f.packed === 'function' ? f.packed() : null;
        if (z) this._send(X.ATLAS_Z, [head, z]);
        else this._send(M.ATLAS, [head, f.alpha]);
        this.sent.atlas.add(id);
    }
    _ensureRamp(id) {
        if (this.sent.ramp.has(id)) return;
        const stops = this.kit.rampList[id];
        if (!stops) return;
        const u = new Uint32Array(2 + stops.length);
        u[0] = id; u[1] = stops.length;
        stops.forEach((c, i) => { u[2 + i] = this.kit.pack(c); });
        this._send(M.RAMP, [words(u)]);
        this.sent.ramp.add(id);
    }
    _ensureRes(r) {
        if (!this.kit) return;
        if (r.atlases) r.atlases.forEach((id) => this._ensureAtlas(id));
        if (r.ramps) r.ramps.forEach((id) => this._ensureRamp(id));
        if (r.images) r.images.forEach((id) => this._ensureImage(id, r.images));
        if (r.layersUsed || r.sublayers) (r.layersUsed || r.sublayers).forEach((id) => this._ensureLayer(id));
    }
    _ensureLayer(id) {
        if (this.sent.layer.has(id)) return;
        const L = this.kit.layerById.get(id);
        if (!L) return;
        this._ensureRes(L);
        const head = Buffer.allocUnsafe(12);
        head.writeUInt32LE(id, 0); head.writeFloatLE(L.w, 4); head.writeFloatLE(L.h, 8);
        this._send(M.LAYER, [head, words(L.words)]);
        this.sent.layer.add(id);
    }
    dropLayer(id) {
        if (this.sent.layer.delete(id) && this.ready) this._write(u32msg(M.DROP_LAYER, [id]));
    }
    _ensureImage(id, keep) {
        const have = this.sent.image.get(id);
        if (have) { have.used = this.useSeq; return; }
        const img = this.kit.imageById && this.kit.imageById.get(id);
        if (!img) return;
        let png = null;
        if (!img.data) {
            if (!(this.native && this.info && this.info.packed)) return;
            try {
                png = img.png || fs.readFileSync(img.file);
            } catch (e) {
                // as a picture the renderer refused: the app draws what it draws without it
                setImmediate(() => this.emit('picture', id, 0, 0));
                return;
            }
        }
        const bytes = img.w * img.h * 4;
        while (this.sent.image.size >= IMG_MAX || this.imageBytes + bytes > IMG_BYTES) {
            let old = null;
            for (const [k, v] of this.sent.image) {
                if (!keep.has(k) && !(this.frameImages && this.frameImages.has(k)) && (!old || v.used < old[1].used)) old = [k, v];
            }
            if (!old) return;            // all held pictures are on this frame: this one draws nothing
            this._dropSent(old[0]);
        }
        const head = Buffer.allocUnsafe(12);
        head.writeUInt32LE(id, 0); head.writeUInt32LE(img.w, 4); head.writeUInt32LE(img.h, 8);
        if (png) {
            head.writeUInt32LE(img.max, 4);
            this._send(X.PNG, [head.slice(0, 8), png]);
            if (img.file) img.png = null;      // read again from its file when sent again
        } else {
            this._send(M.IMAGE, [head, premultiply(img.data)]);
        }
        this.sent.image.set(id, { bytes, used: this.useSeq });
        this.imageBytes += bytes;
    }
    _dropSent(id) {
        const s = this.sent.image.get(id);
        if (!s) return;
        this.sent.image.delete(id); this.imageBytes -= s.bytes;
        if (this.ready) this._write(u32msg(M.DROP_IMAGE, [id]));
    }
    dropImage(img) { this._dropSent(img.imageId); }

    /** Send a recorded frame (record.js Recorder). Returns false if not connected. */
    frame(r) {
        if (!this._live() || !this.placement) return false;
        this.useSeq++;
        this.frameImages = r.images;
        this._ensureRes(r);
        this.frameImages = null;
        return this.frameWords(r.words());
    }
    /** Send a frame of draw op words (Uint32Array). */
    frameWords(u32) {
        if (!this._live() || !this.placement) return false;
        this.waiting = true;
        return this.fd !== null ? this._send(M.FRAME, [words(u32)]) : this._write(msg(M.FRAME, words(u32)));
    }
}

module.exports = { RenderClient, SOCKETS, LAYOUTS, imageOp, OP_IMAGE, videoOp, OP_VIDEO };
