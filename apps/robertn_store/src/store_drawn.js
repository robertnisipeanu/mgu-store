'use strict';
/**
 * The Store's screens drawn by mgu-render (native/mgu-render, its own
 * dialect mgu-render/1 through lib/mgu_render_client.js): the connection,
 * the placement, the page stack, the HMI host states and their proxies,
 * touch, the controller and the package pictures. src/store_frame.js makes
 * each frame.
 *
 * Placement: embed (inside the host state's page template, iDrive 7, while
 * the renderer offers it) or layer (the renderer's own layer over the host
 * state, placed on the app area). src/store_frame.js placement() picks the
 * layout for the box: on iDrive 8 the design's, scaled into it; on iDrive 7
 * one made for the box at scale 1. Logical pixels (touch, claims) are the
 * layout's.
 *
 * Pages: the stack's first page is the tabs; each page opened from it is
 * the host state of the next depth (src/store.js hostName), so the HMI's BACK
 * closes it. A host state's proxies are its focusable buttons, one per
 * pressable item of the drawn page in focus order: the HMI's focus on one
 * draws the focus ring there, a press on one presses the item. Touch in the
 * renderer's claimed area hits the items themselves; a drag scrolls. With
 * the HMI's controller gate (the renderer's `controller`), the dial moves
 * the focus, a tilt moves it to the nearest item that way (left with
 * nothing there closes the page) and a push presses; in embed mode
 * without it, FrontCCU does, with only the tilts east and south (the HMI
 * takes north and west itself).
 *
 * Emits 'mode' (null, 'layer' or 'embed') when what the renderer offers
 * changes (null: the widget screens show), and 'page-focus' (the page) when
 * the HMI gives the top page's host state its focus.
 */
const EventEmitter = require('events');
const { RenderClient } = require('./mgu_render_client.js');
const fs = require('fs');
const kit = require('./kit_record.js');
const png = require('./kit_png.js');
const { setPicture, setPictureSource } = require('./am_widgets.js');
const { frame, layoutOf, dragOf, dragFrame, hit, placement, toward } = require('./store_frame.js');
const { REPOSITORY_HOST, REPOSITORY_CHOICES, hostName, proxyName, proxyCount, repositoryIds } = require('./store_rhmi.js');
const { TABS } = require('./store_ui.js');

const DEPTHS = 3;
const ICON_BYTES = 128 * 1024;          // a package picture: at most this big
const ICONS_KEPT = 48;                  // decoded pictures kept, the most recently shown
const FPS = 60;                         // frames a second at most (mgu-render's fps setting can give another)
const KEEPALIVE_MS = 1000;              // the renderer hides an app silent for 3 s: something at least this often
const CLOSED_RESHOW_MS = 700;           // a touch outside that left the page where it was
const DRAG_PX = 14;
const DRAG_ROWS_PX = 2048;                // a drag's cached rows: at most this high on the device (mgu-render takes 4096)
const PICTURES_MS = 100;                  // a new page's first frame waits at most this long for its pictures
const STATS_LOG = '/run/mgu-render/stats-log';  // mgu-render's per-second stats switch: the Store's own then too
const STATS_OUT = '/dev/shm/robertn_store-stats.log';   // where they go (an OAP app's own log goes to DLT)
const STATS_OUT_MAX = 1024 * 1024;              // bytes kept; past it the file starts again
const TRACE_OUT = '/dev/shm/robertn_store-trace.log';   // the per-frame trace beside mgu-render's (tools/car-test/trace.js)
const TRACE_MAX = 8 * 1024 * 1024;
// FrontCCU frontRotaryEncoderPushButton pushed (short, long): by name or ordinal
const PUSHED = ['DREHGEBER_KURZ_GEDRUECKT', 'DREHGEBER_LANG_GEDRUECKT', 1, 2];
const RELEASED = ['KEINE_BETAETIGUNG', 0];
const DIAL_MAX_STEP = 24;
// FrontCCU frontRotaryEncoderDeflection: a short or long tilt north, east, south or west, by name or ordinal
const TILT = { NORD_KURZ_GEDRUECKT: 'N', NORD_LANG_GEDRUECKT: 'N', OST_KURZ_GEDRUECKT: 'E', OST_LANG_GEDRUECKT: 'E',
    SUED_KURZ_GEDRUECKT: 'S', SUED_LANG_GEDRUECKT: 'S', WEST_KURZ_GEDRUECKT: 'W', WEST_LANG_GEDRUECKT: 'W',
    1: 'N', 2: 'N', 4: 'E', 5: 'E', 7: 'S', 8: 'S', 10: 'W', 11: 'W' };
// centred; any other value not in TILT (invalid, ineffective) keeps the last tilt state
const CENTRED = ['MITTELSTELLUNG', 0];
const tiltOf = (v, last) => TILT[v] || (CENTRED.indexOf(v) >= 0 ? null : last);
// the tilts FrontCCU drives: the HMI gets every tilt too and takes north (its header menu) and west (BACK) itself
const FRONT_TILTS = ['E', 'S'];

const msNow = () => { const t = process.hrtime(); return t[0] * 1e3 + t[1] / 1e6; };
const usNow = () => { const t = process.hrtime(); return t[0] * 1e6 + Math.floor(t[1] / 1e3); };   // CLOCK_MONOTONIC, as mgu-render's

function deepEqual(a, b) {
    if (a === b) {
        return true;
    }
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
        return false;
    }
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) {
            return false;
        }
        for (let i = 0; i < a.length; i++) {
            if (!deepEqual(a[i], b[i])) {
                return false;
            }
        }
        return true;
    }
    if (Array.isArray(b)) {
        return false;
    }
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) {
        return false;
    }
    for (let i = 0; i < ka.length; i++) {
        const k = ka[i];
        if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) {
            return false;
        }
    }
    return true;
}

function snapshotModel(m) {
    return Object.assign({}, m, {
        stack: m.stack.map((p) => Object.assign({}, p)),
        login: m.login ? Object.assign({}, m.login) : m.login,
        held: m.held ? { apps: m.held.apps, services: m.held.services, restart: m.held.restart } : null
    });
}

const isRepositoryPicker = (page) => page.name === REPOSITORY_HOST;
const sourcesOf = (m) => m.connected && m.st && m.st.sources;

/* While mgu-render's stats-log is on, once a second a line into out: the frames built and sent, their build and send
 * times, the touch events and the time they took, and the process's CPU, so its share outside drawing shows. */
class Timing {
    constructor(file, out, traceOut) {
        this.file = file;
        this.out = out;
        this.traceOut = traceOut;
        this.lines = [];                    // trace lines since the last second
        this.sent = 0;                      // frames sent and touches had on this connection
        this.touchesIn = 0;
        this.on = false;
        this.timer = null;
        this._reset();
    }
    setActive(on) {
        if (on && !this.timer) {
            this._reset();
            this.timer = setInterval(() => this._second(), 1000);
            if (this.timer.unref) this.timer.unref();
        } else if (!on && this.timer) {
            clearInterval(this.timer);
            this.timer = null;
            if (this.on && (this.lines.length || this.builds || this.drags || this.touches)) {
                this._second();
            }
        }
    }
    _reset() {
        Object.assign(this, { builds: 0, build: 0, buildMax: 0, model: 0, layout: 0, drags: 0, dragMs: 0, frames: 0, send: 0, touches: 0,
            touchMs: 0 });
        this.cpu = process.cpuUsage();
        this.t0 = msNow();
    }
    /* One step of the trace, "<us> S <step> <n> <kind>": n counts frames sent or touches had on this connection,
     * as mgu-render does. */
    trace(step, n, kind, us) {
        if (this.on) {
            this.lines.push(`${us || usNow()} S ${step} ${n} ${kind || ''}\n`);
        }
    }
    connected() {
        this.sent = 0;
        this.touchesIn = 0;
    }
    _second() {
        fs.access(this.file, (err) => {
            const was = this.on;
            this.on = !err;
            if (this.on && this.lines.length) {
                const text = this.lines.join('');
                fs.stat(this.traceOut, (e, st) => {
                    const write = !e && st.size > TRACE_MAX ? fs.writeFile : fs.appendFile;
                    write(this.traceOut, text, () => { /* a full /dev/shm: the lines are lost */ });
                });
            }
            this.lines = [];
            if (was && this.on && (this.builds || this.drags || this.touches)) {
                const n = this.builds || 1, f = this.frames || 1, c = process.cpuUsage(this.cpu), el = msNow() - this.t0;
                const d = this.drags || 1;
                const line = `${new Date().toISOString()} stats store: ${this.builds} builds avg ${(this.build / n).toFixed(1)} ms ` +
                    `max ${this.buildMax.toFixed(1)} ms (model ${(this.model / n).toFixed(1)}, layout ${(this.layout / n).toFixed(1)}), ` +
                    `${this.drags} drag frames avg ${(this.dragMs / d).toFixed(1)} ms, ${this.frames} frames sent avg ${(this.send / f).toFixed(1)} ms, ` +
                    `${this.touches} touch events ${this.touchMs.toFixed(0)} ms, cpu ${((c.user + c.system) / 10 / el).toFixed(0)} %\n`;
                fs.stat(this.out, (e, st) => {
                    const write = !e && st.size > STATS_OUT_MAX ? fs.writeFile : fs.appendFile;
                    write(this.out, line, () => { /* a full /dev/shm: the line is lost */ });
                });
            }
            this._reset();
        });
    }
    close() { clearInterval(this.timer); this.timer = null; }
}

class Drawn extends EventEmitter {
    /**
     * host: { log, model() (the updater's side of store_ui.js's model),
     * act(act) (a press), set(name, text), show(name, on), openState(name),
     * closeState(name), modes (the host modes the RHMI has) }.
     */
    constructor(host, opts) {
        super();
        this.host = host;
        this.log = host.log;
        this.gpu = (opts && opts.client) || new RenderClient('robertn_store', this.log, { kit, mode: null });
        this._connecting = false;
        this.gpu.fps(FPS);
        this.timing = new Timing((opts && opts.statsLog) || STATS_LOG, (opts && opts.statsOut) || STATS_OUT, (opts && opts.traceOut) || TRACE_OUT);
        this.mode = null;
        this.w = 0;
        this.scale = 1;
        this.layout = null;
        this.viewport = null;
        this.stack = [{ name: 'main' }];
        this.tab = 'store';
        this.filter = 'app';
        this.repository = null;
        this.repositorySlots = [];          // a source's native button is never reassigned during this Store session
        this.repositoryOverflow = null;      // the sources with no native slot, as last warned
        this._focus(0);
        this.scroll = {};
        this.items = [];
        this.proxyBindings = null;
        this.regions = [];
        this.lists = null;                  // the Installed lists' rows as drawn: { apps, services } (ids) and restart (Restart now shown), kept under its pages
        this.listsItems = [];               // and the Installed screen's items then
        this.dragHeld = null;               // the rows held as a drag took the focus off them
        this.visibleHosts = new Set();      // native hosts the HMI has shown
        this.focusLost = false;             // the top host state lost the HMI focus (a popup)
        this.suspended = false;             // the HMI's speller is up
        this.closedHide = false;
        this.on_ = false;
        this.dirty = false;
        this.sentAt = 0;
        this.keepalive = null;
        this.touch = null;
        this.drag = null;                   // a drag's cached layers (_dragFrame), for the page as at gen
        this.gen = 0;                       // counts changes to what the page draws besides a grid's or list's scroll
        this.drawn = null;                  // snapshot of the model the page was last built from, and its focus
        this.drawnFocus = 0;
        this.settleKey = null;              // a released drag's region whose last position is still to be drawn
        this.pageAt = 0;                    // when the page last changed (_page)
        this.held = null;                   // a new page's frame held for its pictures
        this.showing = false;               // _updateShow's frame: sent at once
        this.retired = [];                  // layers to drop once the next frame is sent
        this.ccu = null;
        this.fccu = null;
        this.embedProxies = false;          // the HMI routes presses to embed proxies
        this.pics = new Map();              // picture file -> { img, used }
        this.decoding = new Set();
        this.visibleIcons = [];
        this.picRefresh = null;
        this.picDecoded = false;
        this.packed = false;                // the renderer decodes the pictures (info.packed)
        setPictureSource((f) => this._packedPicture(f));
        this.gpu.on('ready', (screen, info) => {
            this.timing.connected();
            this._ready(info);
        });
        this.gpu.on('close', () => this._setMode(null));
        this.gpu.on('tick', (n) => {
            this.timing.trace('tick', n);
            if (this.dirty) {
                if (this.touch && this.touch.drag) {
                    this._dragFrame(this.touch.region.key, this.touch.gen);
                } else if (this.settleKey && this.drag && this.drag.gen === this.gen) {
                    this._dragFrame(this.settleKey, this.gen);
                } else {
                    this.render();
                }
            }
        });
        this.gpu.on('touch', (phase, x, y) => this._touch(phase, x, y));
        this.gpu.on('closed', () => {
            this.closedHide = true;
            this.on_ = false;
            this.timing.setActive(false);
            this._dropKept();
            setTimeout(() => {
                this.closedHide = false;
                this._updateShow();
            }, CLOSED_RESHOW_MS);
        });
        this.gpu.on('ccu', (e) => this._ccu(e));
        this.gpu.on('picture', (id, w) => {
            if (!w) {
                this._pictureFailed(id);
            }
        });
    }

    connect() {
        if (this._connecting) {
            return;
        }
        this._connecting = true;
        this.gpu.connect();
    }

    /* At shutdown: the connection ends without switching to the widget screens. */
    close() {
        clearInterval(this.keepalive);
        clearTimeout(this.held);
        clearImmediate(this.picRefresh);
        this.picRefresh = null;
        this.timing.close();
        this.gpu.removeAllListeners('close');
        this.gpu.close();
    }

    _ready(info) {
        this.packed = !!(info && info.packed);
        if (!this.packed) {
            this._forgetPacked();
        }
        let mode = null;
        if (info) {
            if (info.modes.indexOf('embed') >= 0 && this.host.modes.indexOf('embed') >= 0) {
                mode = 'embed';
            } else if (info.modes.indexOf('layer') >= 0 && this.host.modes.indexOf('layer') >= 0) {
                mode = 'layer';
            }
        }
        if (mode) {
            const box = mode === 'embed' ? info.embedBox : info.appArea;
            const p = placement(box.w, box.h);
            this.scale = p.scale;
            this.layout = p.layout;
            this.viewport = p.viewport;
            this.w = box.w;
            this.gpu.mode(mode);
            this.gpu.place({ x: box.x, y: box.y, w: box.w, h: box.h, scale: p.scale, ox: p.ox, oy: p.oy });
            this.controller = !!info.controller;
            this.log.info(`renderer: ${mode} ${box.w}x${box.h} at ${box.x},${box.y}, scale ${this.scale.toFixed(3)}`);
        } else {
            this.log.info(`renderer: ${info ? 'no mode the Store has' : 'not mgu-render/1'}; widget screens`);
        }
        this._setMode(mode);
    }

    _setMode(mode) {
        if (mode === this.mode) {
            return;
        }
        this.mode = mode;
        this.touch = null;                  // a gesture the old connection had ends with it
        this._dragEnd();
        this.visibleHosts.clear();
        this.focusLost = false;
        this.reset();
        this._updateShow();
        this.emit('mode', mode);
    }

    reset() {
        this.stack = [{ name: 'main' }];
        this._focus(0);
        this.proxyBindings = null;
        this._page();
    }

    /* Another page: a gesture on the one before ends, and the new page's
     * first frame shows it whole (render: its pictures too). */
    _page() {
        this.pageAt = msNow();
        this.dragHeld = null;
        this.touch = null;
        this.settleKey = null;
    }

    top() {
        return this.stack[this.stack.length - 1];
    }

    _hostKey(depth) {
        const page = this.stack[depth - 1];
        return page && (isRepositoryPicker(page) ? REPOSITORY_HOST : depth);
    }

    _hostDepth(key) {
        const depth = key === REPOSITORY_HOST ? 2 : key;
        return this._hostKey(depth) === key ? depth : 0;
    }

    /* A page over the current one: the next depth's host state. At DEPTHS
     * it takes the top page's place and returns that page (restore). */
    push(page) {
        if (!this.mode) {
            return null;
        }
        this.closePage(isRepositoryPicker);
        const top = this.top();
        top.focus = this.focus;                 // where the HMI's focus comes back to
        top.nativeFocus = this.nativeFocus;
        this._focus(0);
        let replaced = null;
        if (this.stack.length >= DEPTHS) {
            replaced = top;
            this.stack[DEPTHS - 1] = page;
        } else {
            this.stack.push(page);
            this.host.openState(hostName(this.mode, this._hostKey(this.stack.length)));
        }
        this._page();
        this.render();
        return replaced;
    }

    /* Puts back the page push replaced at DEPTHS, with its focus. */
    restore(page) {
        this.stack[this.stack.length - 1] = page;
        this._backTo();
        this._page();
        this.render();
    }

    pop() {
        if (this.stack.length > 1) {
            const key = this._hostKey(this.stack.length);
            this.stack.pop();
            this._backTo();
            this.host.closeState(hostName(this.mode, key));
            this._page();
            this.render();
        }
    }

    /* Closes the top page when pred says it is the one. */
    closePage(pred) {
        if (this.stack.length > 1 && pred(this.top())) {
            this.pop();
        }
    }

    _backTo() {
        const { focus, nativeFocus } = this.top();
        this._focus(typeof focus === 'number' ? focus : -1, nativeFocus);
    }

    _focus(index, slot = null) {
        this.focus = index;
        this.nativeFocus = slot;
    }

    setTab(tab) {
        while (this.stack.length > 1) {
            this.pop();
        }
        const changed = tab !== this.tab;
        this.tab = tab;
        if (changed && (Number.isInteger(this.nativeFocus) ? this.nativeFocus : this.focus) >= TABS.length) {
            this._focus(-1);
        }
        this._page();
        this.render();
    }

    setFilter(filter) {
        this.filter = filter;
        if (isRepositoryPicker(this.top())) {
            this.pop();
        } else {
            this._page();
            this.render();
        }
    }

    toggleRepositories() {
        if (isRepositoryPicker(this.top())) {
            this.pop();
        } else {
            const sources = sourcesOf(this.host.model());
            this.syncRepository(sources);
            const ids = repositoryIds(sources);
            if (ids.some((id) => this.repositorySlots.indexOf(id) >= 0)) {
                delete this.scroll['store.repositories'];
                this.push({ name: REPOSITORY_HOST, ids, slots: this.repositorySlots.slice() });
            }
        }
    }

    /* A source keeps its native button for this Store session. A removed
     * source's button is reused before a new one is added; at capacity the
     * source is left out of the chooser rather than becoming selectable
     * without a native button. */
    _assignRepositorySlots(ids) {
        const slots = this.repositorySlots;
        const missing = [];
        ids.forEach((id) => {
            if (slots.indexOf(id) >= 0) {
                return;
            }
            const hole = slots.indexOf(null);
            if (hole >= 0) {
                slots[hole] = id;
            } else if (slots.length < REPOSITORY_CHOICES) {
                slots.push(id);
            } else if (missing.indexOf(id) < 0) {
                missing.push(id);
            }
        });
        return missing;
    }

    setRepository(id) {
        this.repository = id;
        delete this.scroll['store.grid'];
        this.closePage(isRepositoryPicker);
    }

    suspend(on) {
        this.suspended = on;
        this._updateShow();
    }

    /* The HMI showed or hid a host state. */
    hostVisible(key, visible) {
        if (visible) {
            const depth = this._hostDepth(key);
            if (!depth) {
                return;
            }
            this.visibleHosts.add(key);
            if (depth < this.stack.length) {
                this.stack.length = depth;
                this._backTo();
                this._page();
            }
            this.focusLost = false;
            this.render();
        } else {
            this.visibleHosts.delete(key);
        }
        this._updateShow();
    }

    /* The HMI's focus on a host state. A state under the top one keeps its
     * visibility while pages cover it and gets the focus back when they
     * close (BACK); the top one loses it to an HMI popup. */
    hostFocus(key, focus) {
        const depth = this._hostDepth(key);
        if (!depth) {
            return;
        }
        if (focus && depth < this.stack.length) {
            this.stack.length = depth;
            this._backTo();
            this._page();
            this.render();
        }
        if (depth === this.stack.length) {
            this.focusLost = !focus;
            if (focus) {
                this.emit('page-focus', this.top());
            }
        }
        this._updateShow();
    }

    proxyFocus(key, slot, value) {
        const index = this._proxyIndex(key, slot);
        if (!this.items[index]) {
            return;
        }
        if (value) {
            this._focus(index, slot);
            this.render();
        } else if (key === REPOSITORY_HOST && this.nativeFocus === slot) {
            this._focus(-1);
            this.render();
        }
    }

    proxyPress(key, slot) {
        if (!this.proxyPressScope(key, slot)) {
            return;
        }
        const index = this._proxyIndex(key, slot);
        const page = this.top();
        this._proxyInput();
        this._focus(index, slot);
        this.host.act(this.items[index].act);
        if (this.top() === page && this.focus !== this.drawnFocus) {
            this.render();
        }
    }

    _proxyIndex(key, slot) {
        const bindings = this.proxyBindings;
        return bindings && bindings.page === this.top() && key === this._hostKey(this.stack.length) ? bindings.order[slot] : -1;
    }

    /* A chooser press requires native focus on that same button. RHMI
     * carries a button id, but no identifier for the opening of the page. */
    proxyPressScope(key, slot) {
        const item = this.items[this._proxyIndex(key, slot)];
        if (!item || !item.act) {
            return null;
        }
        if (key === REPOSITORY_HOST && (!this.on_ || this.focusLost || !this.visibleHosts.has(key) || this.nativeFocus !== slot)) {
            return null;
        }
        return this.proxyBindings.key;
    }

    /* An HMI that presses the page template's buttons drives embed mode
     * itself: FrontCCU then stands down (frontCcu). */
    _proxyInput() {
        if (this.mode === 'embed') {
            this.embedProxies = true;
        }
    }

    _shouldShow() {
        return !!this.mode && this.visibleHosts.size > 0 && !this.suspended && !this.closedHide &&
            !(this.mode === 'layer' && this.focusLost);
    }

    _updateShow() {
        const on = this._shouldShow();
        if (on === this.on_ && !(on && !this.gpu.visible)) {
            return;
        }
        this.on_ = on;
        this.timing.setActive(on);
        if (!on) {
            this._dropKept();
        }
        this.gpu.claim(on ? [this.viewport] : []);
        this.gpu.grab(on && !!this.controller);
        if (on) {
            // the frame before it shows: at once (a frame the renderer had may draw layers dropped while hidden)
            this.showing = true;
            this.render();
            this.showing = false;
        }
        this.gpu.show(on);
        clearInterval(this.keepalive);
        // a page that stays as it is: the renderer hears from it without a frame; a frame held for a tick that has
        // not come goes now
        this.keepalive = on ? setInterval(() => {
            if (Date.now() - this.sentAt < KEEPALIVE_MS) {
                return;
            }
            if (this.dirty) {
                this.render(true);
            } else {
                this.gpu.alive();
            }
        }, KEEPALIVE_MS) : null;
    }

    /* Draws the frame (sent while the renderer is ready, one at a time) and
     * then writes the top host state's proxies. A page not shown is built
     * when it shows (_updateShow). same: nothing but a scroll changed since
     * the last build. */
    render(same, pre, forceGen) {
        if (!this.mode || !this.w || !this.on_) {
            return;
        }
        this.settleKey = null;
        const b0 = this.timing.on ? usNow() : 0;
        const t0 = this.timing.on ? msNow() : 0;
        const m = pre || this._model();
        const page = this.top();
        if (isRepositoryPicker(page) && !deepEqual(page.ids, repositoryIds(sourcesOf(m)))) {
            // A native press queued against this list must not select a different row.
            this.pop();
            return;
        }
        const modelSame = !forceGen && !!this.drawn && deepEqual(m, this.drawn);
        const prevScroll = Object.assign({}, this.scroll);
        this.drawn = snapshotModel(m);
        const tm = t0 ? msNow() : 0;
        const opts = { textScale: this.scale, focus: this.focus, nativeFocus: this.nativeFocus, scroll: this.scroll, layout: this.layout };
        let r = frame(m, opts);
        // a page whose items shrank under the focus (a button hidden): the focus on its last item
        if (r.focus >= r.items.length && r.items.length) {
            opts.focus = r.items.length - 1;
            r = frame(m, opts);
        }
        this.focus = r.focus;
        this.drawnFocus = this.focus;
        if (t0) { this.timing.model += tm - t0; this.timing.layout += msNow() - tm; }
        let scrollChanged = false;
        const sk = Object.keys(this.scroll);
        if (sk.length !== Object.keys(prevScroll).length) {
            scrollChanged = true;
        } else {
            for (let i = 0; i < sk.length; i++) {
                if (this.scroll[sk[i]] !== prevScroll[sk[i]]) {
                    scrollChanged = true;
                    break;
                }
            }
        }
        if (!modelSame || (!same && scrollChanged)) {
            this.gen++;
        }
        const rec = r.rec;
        this._adoptLayout(r);
        if (r.screen === 'installed') {
            this.lists = { apps: r.values.apps.items.map((i) => i.id), services: r.values.services.items.map((i) => i.id),
                restart: !r.values.restartNow.hidden };
            this.listsItems = r.items;
        } else if (this.stack.length === 1) {
            this.lists = null;
        }
        this._pictures(r.icons);
        if (this.drag && this.drag.gen !== this.gen) {
            this._dragEnd();                // a drag goes on from this page
        }
        if (t0) {
            const ms = msNow() - t0;
            this.timing.builds++; this.timing.build += ms; this.timing.buildMax = Math.max(this.timing.buildMax, ms);
        }
        const b1 = b0 ? usNow() : 0;
        const now = Date.now();
        clearTimeout(this.held);
        this.held = null;
        const since = msNow() - this.pageAt;
        if (!this.showing && since < PICTURES_MS && r.icons.some((f) => this.decoding.has(f))) {
            // a new page: shown once its pictures are decoded (refresh), or as it is at PICTURES_MS
            this.held = setTimeout(() => {
                this.held = null;
                this.render(true);
            }, PICTURES_MS - since);
        } else if (!this.showing && this.gpu.waiting && now - this.sentAt < KEEPALIVE_MS) {
            this.dirty = true;
        } else {
            this.dirty = false;
            this.sentAt = now;
            this._send(rec, b0, b1, 'whole');
        }
        this._proxies();
    }

    /* The model may have changed (the updater's state, pictures decoded): built again now, or, while a drag
     * moves cached rows, once the drag ends (its release builds the page); decoded pictures redraw the rows. A
     * state the page was built from already draws nothing; its proxies are written again where they differ. A page
     * not shown waits until it shows. */
    refresh(pictures) {
        if (!this.on_) {
            return;
        }
        let pre = null;
        let same = false;
        if (!pictures && this.mode) {
            pre = this._model();
            same = !!this.drawn && deepEqual(pre, this.drawn);
        }
        if (this.touch && this.touch.drag) {
            if (!same) {
                this.gen++;
                if (pictures && this.drag) {
                    this.drag.rowsStale = true;
                }
            }
            return;
        }
        if (same && this.focus === this.drawnFocus) {
            this._proxies();                // cells the host asked to be written again
            return;
        }
        this.render(false, pre, !!pictures);
    }

    syncRepository(sources) {
        if (Array.isArray(sources)) {
            const current = repositoryIds(sources);
            const ids = new Set(current);
            if (!ids.has(this.repository)) {
                this.repository = null;
            }
            // A removed choice leaves a hidden slot, even if its source id is added again.
            this.repositorySlots.forEach((id, i) => {
                if (!ids.has(id)) {
                    this.repositorySlots[i] = null;
                }
            });
            if (this.mode) {
                const missing = this._assignRepositorySlots(current);
                const overflow = missing.join('\0');
                if (overflow !== this.repositoryOverflow) {
                    this.repositoryOverflow = overflow;
                    if (missing.length) {
                        this.log.warn(`repository chooser: no native slot for ${missing.length} repositories (limit ${REPOSITORY_CHOICES})`);
                    }
                }
                // A selected source without a native choice cannot be shown in the chooser.
                if (this.repository !== null && this.repositorySlots.indexOf(this.repository) < 0) {
                    this.repository = null;
                }
            }
        }
    }

    _model() {
        const m = this.host.model();
        this.syncRepository(sourcesOf(m));
        return Object.assign(m, { stack: this.stack, tab: this.tab, filter: this.filter, held: this._held(),
            repository: this.repository, repositoriesOpen: isRepositoryPicker(this.top()) });
    }

    /* The Installed lists' rows and its Restart now as drawn while the focus
     * is on one of the rows (the HMI's focus stays on its proxy: the rows
     * under it stay where they are; a page opened from one comes back to it), and after a drag took
     * the focus off them until the focus moves; else null. */
    _held() {
        if (!this.lists || this.tab !== 'installed' || this.stack.length > 1) {
            return null;
        }
        const it = this.listsItems[this.focus];
        return it && /^installed\./.test(it.list || '') ? this.lists : this.focus === -1 ? this.dragHeld : null;
    }

    /* Sends a frame (built from b0 to b1, us, when traced), then drops the
     * layers retired before it (none of them drawn by it or any frame after). */
    _send(rec, b0, b1, kind) {
        const t1 = this.timing.on ? msNow() : 0;
        // the frames mgu-render gets: those RenderClient.frame() writes (false from it can also mean the socket's
        // buffer is full, the frame still on its way)
        const written = this.gpu.ready && this.gpu.native && !!this.gpu.placement;
        const ts = this.timing.on ? usNow() : 0;      // before the write: mgu-render may have it before the write returns
        this.gpu.frame(rec);
        if (written) {
            const n = ++this.timing.sent;
            if (b0) {
                this.timing.trace('build-start', n, kind, b0);
                this.timing.trace('build-end', n, kind, b1);
            }
            this.timing.trace('send', n, '', ts);
        }
        if (t1) { this.timing.frames++; this.timing.send += msNow() - t1; }
        this.retired.forEach((L) => {
            kit.dropLayer(L);
            this.gpu.dropLayer(L.layerId);
        });
        this.retired = [];
    }

    /* A frame of a drag (the touch drags a region): the page as it was when
     * the drag started, without the dragged grid's or list's rows, and those
     * rows are cached layers, so a frame is the two, the rows moved, and the
     * grid's scroll bar. The rows are drawn again when the ones shown leave
     * them; both when the page changed (gen) since. key: the grid or list;
     * gen: the page's as the touch started. */
    _dragFrame(key, gen) {
        if (!this.on_) {
            this.render();
            return;
        }
        const now = Date.now();
        if (this.gpu.waiting && now - this.sentAt < KEEPALIVE_MS) {
            this.dirty = true;
            return;
        }
        const b0 = this.timing.on ? usNow() : 0;
        const t0 = this.timing.on ? msNow() : 0;
        if (this.drag && (this.drag.key !== key || this.drag.gen !== gen)) {
            this._dragEnd();
        }
        const d = this.drag || (this.drag = this._dragStart(key, gen));
        if (!d) {
            this.render();
            return;
        }
        const v = d.view, top = this.scroll[key] || 0;
        if (!d.rowsLayer || d.rowsStale || top < d.from || top + v.shown > d.from + d.n + 1e-6) {
            this._dragRows(d, top);
        }
        const r = dragFrame(v, d.baseLayer, d.rowsLayer, d.from, top, this.scale);
        if (t0) { this.timing.drags++; this.timing.dragMs += msNow() - t0; }
        const b1 = b0 ? usNow() : 0;
        this.dirty = false;
        this.settleKey = null;
        this.sentAt = now;
        this._send(r, b0, b1, 'drag');
    }

    _dragStart(key, gen) {
        const view = dragOf(this._model(), { textScale: this.scale, scroll: this.scroll, layout: this.layout }, key);
        if (!view) {
            return null;
        }
        return { key, gen, view, baseLayer: kit.makeLayer(view.rec.w, view.rec.h, (r) => r.append(view.rec), this.scale), rowsLayer: null,
            from: 0, n: 0 };
    }

    /* The rows around top that fit DRAG_ROWS_PX, as the rows' layer; the
     * one before is retired. */
    _dragRows(d, top) {
        const v = d.view;
        const whole = Math.ceil(v.shown) + 1;
        const n = Math.min(v.rows, Math.max(whole, Math.floor(DRAG_ROWS_PX / (v.step * this.scale))));
        const from = Math.max(0, Math.min(v.rows - n, Math.floor(top) - Math.floor((n - whole) / 2)));
        const rec = v.draw(from, n);
        if (d.rowsLayer) {
            this.retired.push(d.rowsLayer);
        }
        d.rowsLayer = kit.makeLayer(v.box.w, n * v.step, (r) => r.append(rec), this.scale);
        d.rowsStale = false;
        d.from = from;
        d.n = n;
    }

    /* Hidden: the drag's layers and those retired dropped now (the next frame, once shown, is built whole). */
    _dropKept() {
        this._dragEnd();
        this.retired.forEach((L) => {
            kit.dropLayer(L);
            this.gpu.dropLayer(L.layerId);
        });
        this.retired = [];
    }

    /* The drag's layers retired: dropped after the next frame sent. */
    _dragEnd() {
        const d = this.drag;
        this.drag = null;
        if (d) {
            this.retired.push(d.baseLayer);
            if (d.rowsLayer) {
                this.retired.push(d.rowsLayer);
            }
        }
    }

    /* A drag ended. The page unchanged since it started: what a press finds where the rows came to rest, and
     * the last position drawn from the drag's layers when it is still to go; else the page built again. */
    _settle(t) {
        if (!this.drag || this.drag.gen !== this.gen || this.drag.key !== t.region.key) {
            this.render();
            return;
        }
        this.timing.trace('settle-start', this.timing.sent);
        const l = layoutOf(this._model(), { focus: this.focus, nativeFocus: this.nativeFocus, scroll: this.scroll, layout: this.layout });
        this.focus = this.drawnFocus = l.focus;
        this._adoptLayout(l);
        this._proxies();
        this._pictures(l.icons);
        this.timing.trace('settle-end', this.timing.sent);
        if (this.dirty) {
            this.settleKey = t.region.key;
            if (!this.gpu.waiting) {
                this._dragFrame(this.settleKey, this.gen);
            }
        }
    }

    _adoptLayout(layout) {
        this.items = layout.items;
        this.regions = layout.regions;
        const page = this.top();
        if (!this.proxyBindings || this.proxyBindings.page !== page) {
            this.proxyBindings = { page, key: Symbol() };
        }
        this.proxyBindings.order = layout.proxies;
    }

    _proxies() {
        const key = this._hostKey(this.stack.length);
        const bindings = this.proxyBindings;
        if (!bindings || bindings.page !== this.top()) {
            return;
        }
        const n = proxyCount(key);
        for (let i = 0; i < n; i++) {
            const name = proxyName(this.mode, key, i);
            const it = this.items[bindings.order[i]];
            if (it) {
                this.host.set(name, it.label);
            }
            this.host.show(name, !!it);
        }
    }

    _touch(phase, x, y) {
        this.timing.trace('touch', ++this.timing.touchesIn, phase);
        const t0 = this.timing.on ? msNow() : 0;
        this._touchEvent(phase, x, y);
        if (t0) { this.timing.touches++; this.timing.touchMs += msNow() - t0; }
    }

    _touchEvent(phase, x, y) {
        if (phase === 'down') {
            this.touch = { x, y, item: hit(this.items, x, y), drag: false, region: this.regions.find((g) =>
                x >= g.x && x < g.x + g.w && y >= g.y && y < g.y + g.h) || null };
            this.touch.gen = this.gen;
            if (this.touch.region) {
                this.touch.from = this.scroll[this.touch.region.key] || 0;
                if (this.on_ && this.touch.region.max > 0 &&
                    (!this.drag || this.drag.key !== this.touch.region.key || this.drag.gen !== this.gen)) {
                    this._dragEnd();
                    this.drag = this._dragStart(this.touch.region.key, this.gen);
                    if (this.drag) {
                        this._dragRows(this.drag, this.touch.from);
                    }
                }
            }
        } else if (this.touch && phase === 'move') {
            const t = this.touch;
            if (!t.drag && t.region && Math.abs(y - t.y) > DRAG_PX) {
                t.drag = true;
            }
            if (t.drag) {
                const step = t.region.step;     // whole pixels: the rows' layer lands where the frame built whole draws them
                const top = Math.max(0, Math.min(t.region.max, Math.round(t.from * step + t.y - y) / step));
                if (top === (this.scroll[t.region.key] || 0) && this.focus === -1) {
                    return;
                }
                this.scroll[t.region.key] = top;
                if (this.focus >= 0) {
                    this.dragHeld = this._held();
                }
                this._focus(-1);
                if (this.on_ && this.gpu.waiting) {
                    this.dirty = true;          // drawn on the renderer's TICK
                } else {
                    this._dragFrame(t.region.key, t.gen);
                }
            }
        } else if (this.touch && phase === 'up') {
            const t = this.touch;
            this.touch = null;
            if (t.drag) {
                this._settle(t);
            } else if (t.item >= 0 && hit(this.items, x, y) === t.item) {
                this.host.act(this.items[t.item].act);
            }
        }
    }

    /* The package pictures visible on the frame (components[].icon, files the
     * updater leaves readable): decoded once, the ICONS_KEPT most recently
     * shown kept. Where the renderer decodes them, each file is read as the
     * first frame that draws it is built (_packedPicture); else it is decoded
     * here and drawn from the next frame on. A file that is missing, too big
     * or no PNG draws the letter tile. */
    _pictures(files) {
        const now = Date.now();
        this.visibleIcons = files;
        files.forEach((f) => {
            const p = this.pics.get(f);
            if (p) {
                p.used = now;
            }
        });
        if (this.packed) {
            this._evict();
            return;
        }
        files.filter((f) => !this.pics.has(f) && !this.decoding.has(f)).forEach((f) => {
            this.decoding.add(f);
            fs.stat(f, (se, s) => {
                if (se || !s.isFile() || s.size > ICON_BYTES) {
                    this._pictureDone(f, null, false);
                    return;
                }
                fs.readFile(f, (err, buf) => {
                    if (err || buf.length > ICON_BYTES) {
                        this._pictureDone(f, null, false);
                        return;
                    }
                    png.decodeAsync(buf, (e, img) => {
                        let pic = null;
                        if (!e) {
                            const small = png.fit(img, this.layout ? 128 : 256);
                            pic = kit.makeImage(small.w, small.h, small.data);
                            setPicture(f, pic);
                        }
                        this._pictureDone(f, pic, true);
                    });
                });
            });
        });
    }

    /* A picture a frame being built draws, with a renderer that decodes it: the file read now and handed to the
     * renderer as it is, so this frame draws it. null: the letter tile (or the picture read some other way). */
    _packedPicture(f) {
        if (!this.packed || this.pics.has(f) || this.decoding.has(f)) {
            return null;
        }
        let pic = null;
        try {
            const st = fs.statSync(f);
            const buf = st.isFile() && st.size <= ICON_BYTES ? fs.readFileSync(f) : null;
            const max = this.layout ? 128 : 256;
            const size = buf && buf.length <= ICON_BYTES ? png.size(buf, max) : null;
            pic = size ? kit.makePng(f, buf, size.w, size.h, max) : null;
        } catch (e) {
            pic = null;
        }
        this.pics.set(f, { img: pic, used: Date.now() });
        if (pic) {
            setPicture(f, pic);
        }
        return pic;
    }

    /* Past ICONS_KEPT: the least recently shown pictures not on the frame dropped. */
    _evict() {
        const keep = this.visibleIcons;
        Array.from(this.pics.entries()).filter(([k]) => keep.indexOf(k) < 0).sort((a, b) => a[1].used - b[1].used)
            .slice(0, Math.max(0, this.pics.size - ICONS_KEPT)).forEach(([k, v]) => {
                this.pics.delete(k);
                setPicture(k, null);
                if (v.img) {
                    this.gpu.dropImage(v.img);
                    kit.dropImage(v.img);
                }
            });
    }

    _pictureDone(f, pic, decoded) {
        this.decoding.delete(f);
        this.pics.set(f, { img: pic, used: Date.now() });
        if (decoded) {
            this._evict();
        }
        // while a new page waits for its visible pictures, wait until the last one finishes (or PICTURES_MS fires)
        if (this.held && this.visibleIcons.some((k) => this.decoding.has(k))) {
            if (decoded) {
                this.picDecoded = true;
            }
            return;
        }
        if (decoded) {
            this.picDecoded = true;
        }
        if (!decoded && !this.held) {
            return;
        }
        if (!this.picRefresh) {
            this.picRefresh = setImmediate(() => {
                const needRefresh = this.picDecoded;
                this.picRefresh = null;
                this.picDecoded = false;
                if (needRefresh) {
                    this.refresh(true);
                } else if (this.held) {
                    this.render(true);
                }
            });
        }
    }

    /* A picture the renderer could not make from its file: the letter tile. */
    _pictureFailed(id) {
        this.pics.forEach((v, k) => {
            if (v.img && v.img.imageId === id) {
                this.log.warn(`picture ${k}: not drawn by the renderer`);
                setPicture(k, null);
                this.gpu.dropImage(v.img);
                kit.dropImage(v.img);
                v.img = null;
                this.picDecoded = true;
                if (!this.picRefresh) {
                    this.picRefresh = setImmediate(() => {
                        this.picRefresh = null;
                        this.picDecoded = false;
                        this.refresh(true);
                    });
                }
            }
        });
    }

    /* A renderer that does not decode pictures: those it was to decode are read and decoded here again. */
    _forgetPacked() {
        this.pics.forEach((v, k) => {
            if (v.img && !v.img.data) {
                this.pics.delete(k);
                setPicture(k, null);
                kit.dropImage(v.img);
            }
        });
    }

    /* A FrontCCU.statusRotaryEncoderState sample. In embed mode without the
     * controller gate the dial and push come from here while the page has
     * the HMI's focus, until the HMI presses one of the page template's
     * buttons itself (some HMIs route them neither focus nor
     * presses). An invalid counter keeps the last valid
     * one; a push value other than pushed or released keeps the last state;
     * a new sequence number while pushed is a new push; a tilt east or south
     * counts when it starts, the first sample's too, and a value other than
     * a tilt or centred keeps the last tilt state. */
    frontCcu(s) {
        const last = this.fccu;
        const op = s && s.frontRotaryEncoderOperation;
        const push = s && s.frontRotaryEncoderPushButton;
        const seq = s && s.frontSequenceNumberOperatingElement;
        const tilt = tiltOf(s && s.frontRotaryEncoderDeflection, last ? last.tilt : null);
        this.fccu = {
            knob: typeof op === 'number' && op !== 0xffff ? op : (last ? last.knob : 0xffff),
            press: PUSHED.indexOf(push) >= 0 ? true : RELEASED.indexOf(push) >= 0 ? false : !!(last && last.press),
            seq: PUSHED.indexOf(push) >= 0 ? seq : last && last.seq,
            tilt
        };
        if (this.mode === 'embed' && !this.controller && !this.embedProxies && !this.focusLost) {
            if (last) {
                this._dial(last.knob, this.fccu.knob, PUSHED.indexOf(push) >= 0 &&
                    (!last.press || (seq !== undefined && seq !== last.seq)));
            }
            if (FRONT_TILTS.indexOf(tilt) >= 0 && tilt !== (last && last.tilt)) {
                this._tilt(tilt);
            }
        }
    }

    _ccu(e) {
        const last = this.ccu;
        const tilt = tiltOf(e.tilt, last ? last.dir : null);
        this.ccu = Object.assign({}, e, { dir: tilt });
        if (last) {
            this._dial(last.knob, e.knob, e.press && e.press !== last.press && e.seq !== last.seq);
        }
        if (tilt && tilt !== (last && last.dir)) {
            this._tilt(tilt);
        }
    }

    /* A tilt moves the focus to the nearest item that way (with no focus yet,
     * to the first); left with nothing there closes the page, as BACK does. */
    _tilt(dir) {
        if (!this.on_) {
            return;
        }
        const to = this.focus < 0 ? (this.items.length ? 0 : null) : toward(this.items, this.focus, dir);
        if (to !== null) {
            this._focus(to);
            this.render();
        } else if (dir === 'W') {
            this.pop();
        }
    }

    /* The dial counter moves the focus, a push presses the focused item. A
     * jump past DIAL_MAX_STEP detents is a stale or garbage sample. */
    _dial(from, to, pushed) {
        if (!this.on_) {
            return;
        }
        const steps = ((to - from + 0x18000) % 0x10000) - 0x8000;
        if (to !== 0xffff && from !== 0xffff && steps !== 0 && Math.abs(steps) <= DIAL_MAX_STEP) {
            this._focus(Math.max(0, Math.min(this.items.length - 1, (this.focus < 0 ? 0 : this.focus + steps))));
            this.render();
        }
        if (pushed && this.items[this.focus] && this.items[this.focus].act) {
            this.host.act(this.items[this.focus].act);
        }
    }
}

module.exports = { Drawn, DEPTHS, Timing };
