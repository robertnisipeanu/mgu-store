'use strict';
/**
 * The Store's screens laid out for a box under 700 px high (iDrive 7: the
 * page template's 1796 x 632, or the app area's 1790 x 638), at scale 1:
 * the same screens and element names as src/am_screens.js (App Manager 2's
 * iDrive 8 design), so src/store_ui.js gives both their values, but with a
 * one-row header (title, status, filters, online state), small margins,
 * three rows of tiles, list rows and buttons sized for the iDrive 7's text.
 *
 *   compact(w, h) -> { design: { w, h }, screens }
 *
 * Every element stays inside the box with room for the focus ring (8 px
 * out, 5 px wide).
 */

const M = 14;                 // the box's margin: the focus ring's room
const RAIL = 150;
const NAV_ITEMS = 'Store, grid\nInstalled, check\nSources, sources\nSettings, gear';
const TEXT = 'text';
const DIM = 'dim';
const AMBER = '#ffb020';
const BLUE = '#3d9bff';

const el = (name, gpu, x, y, w, h, opts, onTap) => Object.assign({ name, rtype: 'gpu', gpu, x: Math.round(x), y: Math.round(y),
    w: Math.round(w), h: Math.round(h), opts }, onTap ? { onTap } : {});
const text = (name, x, y, w, h, t, size, font, color, extra) => el(name, 'text', x, y, w, h,
    Object.assign({ text: t, size, font: font || 'label', align: 'left', color: color || TEXT }, extra || {}));
const button = (name, x, y, w, h, t, style, size, extra) => el(name, 'vbutton', x, y, w, h,
    Object.assign({ text: t, vicon: '', style: style || 'outline', size }, extra || {}), `event:${name}`);

function compact(W, H) {
    const X = M + RAIL + 16;          // the content's left edge
    const R = W - M;                  // its right edge
    const B = H - M;                  // its bottom
    const CW = R - X;
    const nav = (sel) => el('nav', 'sideNav', M, M, RAIL, H - 2 * M, { items: NAV_ITEMS, sel, labelSize: 24 });
    const screen = (name, sel, components) => ({ kind: 'gpu', name, theme: 'm_tricolour', bg: 'theme',
        components: [nav(sel)].concat(components) });
    // the header row: the title, then the status on its baseline (one right after the title moved right of a longer title)
    const HEAD = M + 64;
    const title = (t, x) => text('title', x === undefined ? X : x, M + 2, 640, 60, t, 50, 'bold');
    const status = (name, x, w, color) => text(name, x, M + 24, w, 30, '', 23, 'label', color || DIM);
    const after = (name, x, w, color) => text(name, x, M + 24, w, 30, '', 23, 'label', color || DIM, { after: 'title' });
    const back = () => el('back', 'vbutton', X, M, 64, 64, { text: '', vicon: 'back', style: 'round', color: '#f4f7fb' }, 'event:back');
    const BTN_H = 76;
    const GRID_Y = HEAD + 10;
    const grid = () => el('grid', 'appGrid', X - 8, GRID_Y, CW + 8, B - GRID_Y, { items: '', cols: 5, tileH: Math.floor((B - GRID_Y) / 3),
        iconK: 0.46, titleSize: 28, subSize: 22, empty: '' });
    const LIST = { rowH: 92, titleSize: 28, subSize: 22, ctlK: 0.85 };
    const list = (name, x, y, w, h, extra) => el(name, 'appList', x, y, w, h, Object.assign({ items: '' }, LIST, extra || {}));
    const label = (name, x, y, t) => text(name, x, y, 400, 26, t, 20, 'bold', DIM);

    // Update all's button, and Restart now beside it while a restart waits (store_ui.js restartNow); shown, it moves shift
    const HB_W = 360;
    const HB_H = 66;
    const restartNow = (x, shift) => button('restartNow', x, M, HB_W, HB_H, 'Restart now', 'primary', 25,
        { vicon: 'refresh', color: BLUE, hidden: true, shift });

    const SAFE_W = 470;
    const FILTER_W = 420;
    const ONLINE_W = 190;
    const filterX = R - ONLINE_W - 58 - FILTER_W;
    const store = screen('store', 0, [
        title('Store'),
        after('subtitle', X + 160, filterX - X - 180),
        restartNow(filterX - 16 - HB_W, { subtitle: [0, -HB_W - 16] }),
        // Leave safe mode in Restart now's place (store_ui.js safeModeOff), wider for its longer words
        button('safeModeOff', filterX - 16 - SAFE_W, M, SAFE_W, HB_H, 'Leave safe mode', 'primary', 25,
            { vicon: 'unlock', color: BLUE, hidden: true, shift: { subtitle: [0, -SAFE_W - 16] } }),
        el('filter', 'tabs', filterX, M + 2, FILTER_W, 60, { items: 'All,Apps,Tools', sel: 0, style: 'joined', size: 24 }),
        button('sourceFilter', filterX + FILTER_W + 14, 7, 88, 78, '', 'funnel', 41),
        el('online', 'chips', R - 146, M + 8, 146, 48, { items: '', align: 'right', fit: true }),
        grid()
    ]);
    const colW = (CW - 24) / 2;
    const LIST_Y = HEAD + 38;
    const installed = screen('installed', 1, [
        title('Installed'),
        after('subtitle', X + 240, CW - 240 - 380),
        button('updateAll', R - HB_W, M, HB_W, HB_H, '', 'primary', 25, { vicon: 'arrowDown', color: BLUE }),
        restartNow(R - HB_W, { updateAll: [-HB_W - 16, 0], subtitle: [0, -HB_W - 16] }),
        label('appsLabel', X, HEAD + 8, 'APPS'),
        list('apps', X, LIST_Y, colW, B - LIST_Y, { empty: 'No apps installed' }),
        label('svcLabel', X + colW + 24, HEAD + 8, 'HEAD-UNIT TOOLS'),
        list('services', X + colW + 24, LIST_Y, colW, B - LIST_Y)
    ]);

    // a component's page: what it is on the left, the versions and the buttons in the panel on the right
    const PW = 470;
    const px = R - PW;
    const lw = px - X - 24;
    const ix = X + 224;
    const secondaryY = B - BTN_H - 14;
    const primaryY = secondaryY - 12 - 84;
    const app = screen('app', 0, [
        back(),
        el('icon', 'appIcon', X + 84, M, 120, 120, { vicon: '', colors: '#3a4352,#232a35' }),
        text('name', ix, M, lw - 224, 72, '', 63, 'bold'),
        text('author', ix, M + 76, lw - 224, 32, '', 27, 'label', DIM),
        el('facts', 'chips', ix, M + 114, lw - 224, 44, { items: '' }),
        text('desc', X, M + 176, lw, B - M - 176 - 84, '', 27, 'label', TEXT, { wrap: true }),
        text('problem', X, B - 76, lw, 76, '', 27, 'label', AMBER, { wrap: true }),
        el('panel', 'rect', px, M, PW, H - 2 * M, { color: 'panelTop', radius: 20 }),
        text('instLabel', px + 20, M + 16, 200, 28, '', 22, 'label', DIM),
        text('instValue', px + 20, M + 46, 200, 58, '', 46, 'num'),
        text('availLabel', px + 230, M + 16, 220, 28, '', 22, 'label', DIM),
        text('availValue', px + 230, M + 46, 220, 58, '', 46, 'num', BLUE),
        text('note1', px + 20, M + 118, PW - 40, 32, '', 25, 'label', DIM),
        text('note2', px + 20, M + 154, PW - 40, 32, '', 25, 'label', DIM),
        text('note3', px + 20, M + 190, PW - 40, 32, '', 25, 'label', AMBER),
        el('progress', 'progress', px + 20, primaryY - 104, PW - 40, 90, { label: '', right: '', sub: '', value: 0, percent: false,
            size: 24, hidden: true }),
        button('primary', px + 20, primaryY, PW - 40, 84, '', 'primary', 30, { vicon: 'arrowDown', color: BLUE }),
        button('secondary', px + 20, secondaryY, PW - 40, BTN_H, '', 'outline', 28, { vicon: 'trash' })
    ]);

    // the confirm sheet over the page
    const SW = Math.min(1200, CW);
    const SH = 400;
    const sx = X + (CW - SW) / 2;
    const sy = (H - SH) / 2;
    const BW = (SW - 100) / 2;
    const confirm = screen('confirm', 0, [
        el('sheet', 'sheet', sx, sy, SW, SH, { radius: 24 }),
        el('icon', 'appIcon', sx + 40, sy + 36, 110, 110, { vicon: '', colors: '#3a4352,#232a35' }),
        text('title', sx + 176, sy + 44, SW - 216, 50, '', 41, 'bold'),
        text('text', sx + 176, sy + 100, SW - 216, 66, '', 26, 'label', DIM, { wrap: true }),
        button('also', sx + 176, sy + 176, SW - 216, 76, '', 'outline', 28, { vicon: 'trash', hidden: true }),
        button('now', sx + 40, sy + SH - 126, BW, 90, '', 'primary', 31, { color: BLUE }),
        button('later', sx + 60 + BW, sy + SH - 126, BW, 90, 'Cancel', 'outline', 31),
        text('note', sx + 40, sy + SH - 30, SW - 80, 24, '', 21, 'label', DIM, { align: 'center' })
    ]);

    const QR_PW = 430;
    const qx = R - QR_PW;
    const sw = qx - ix - 24;
    // the panel's line above its button (a code's status)
    const codeNoteY = B - BTN_H - 14 - 12 - 56;
    const source = screen('source', 3, [
        back(),
        el('icon', 'appIcon', X + 84, M, 120, 120, { vicon: 'lock', kind: 'service', colors: '#3a4352,#232a35' }),
        text('name', ix, M, sw, 62, '', 53, 'bold'),
        text('state', ix, M + 66, sw, 32, '', 27, 'label', DIM),
        el('facts', 'chips', ix, M + 104, sw, 44, { items: [] }),
        text('desc', X, M + 166, qx - X - 24, B - BTN_H - 24 - M - 166, '', 26, 'label', AMBER, { wrap: true }),
        el('panel', 'rect', qx, M, QR_PW, H - 2 * M, { color: 'panelTop', radius: 20 }),
        text('appLabel', qx + 20, M + 14, QR_PW - 40, 34, '', 26, 'bold'),
        el('appQr', 'qr', qx + 30, M + 58, QR_PW - 60, QR_PW - 60, { text: '' }),
        text('appUrl', qx + 20, B - 40, QR_PW - 40, 26, '', 17, 'label', DIM),
        // an https source's codes in the panel, Add licence code at its foot
        list('codes', qx + 12, M + 12, QR_PW - 24, codeNoteY - 8 - M - 12, { empty: '' }),
        text('codeNote', qx + 20, codeNoteY, QR_PW - 40, 56, '', 21, 'label', AMBER, { wrap: true }),
        button('addCode', qx + 20, B - BTN_H - 14, QR_PW - 40, BTN_H, 'Add licence code', 'outline', 28, { vicon: 'plus', hidden: true }),
        button('remove', X, B - BTN_H, 330, BTN_H, 'Remove', 'outline', 29, { vicon: 'trash' }),
        button('edit', X + 346, B - BTN_H, 330, BTN_H, 'Edit', 'outline', 29, { vicon: 'wrench', hidden: true })
    ]);
    // an offer: what it is on the left, Scan to buy over its buyUrl's QR code, and Enter licence code, in the panel on the right
    const offer = screen('offer', 0, [
        back(),
        el('icon', 'appIcon', X + 84, M, 120, 120, { vicon: '', colors: '#3a4352,#232a35' }),
        text('name', ix, M, sw, 72, '', 63, 'bold'),
        text('author', ix, M + 76, sw, 32, '', 27, 'label', DIM),
        el('facts', 'chips', ix, M + 114, sw, 44, { items: [] }),
        text('desc', X, M + 176, qx - X - 24, B - M - 176 - 84, '', 27, 'label', TEXT, { wrap: true }),
        el('panel', 'rect', qx, M, QR_PW, H - 2 * M, { color: 'panelTop', radius: 20 }),
        text('qrLabel', qx + 20, M + 12, QR_PW - 40, 32, '', 25, 'bold', TEXT, { align: 'center' }),
        el('qr', 'qr', qx + 50, M + 50, QR_PW - 100, QR_PW - 100, { text: '' }),
        text('note', qx + 20, codeNoteY, QR_PW - 40, 56, '', 21, 'label', AMBER, { wrap: true }),
        button('code', qx + 20, B - BTN_H - 14, QR_PW - 40, BTN_H, 'Enter licence code', 'primary', 28, { vicon: 'plus', color: BLUE }),
        // its status where an app page shows its install's progress label, up to three lines
        text('status', qx + 20, B - BTN_H - 14 - 12 - 84 - 104, QR_PW - 40, 90, '', 24, 'label', TEXT, { wrap: true })
    ]);

    const titleX = X + 84;
    const accounts = screen('accounts', 3, [
        back(),
        title('Accounts', titleX),
        after('status', titleX + 260, CW - 360),
        list('list', X, HEAD + 14, Math.min(1100, CW), B - BTN_H - 16 - HEAD - 14, { empty: 'None' }),
        button('signIn', X, B - BTN_H, 520, BTN_H, 'Sign in with GitHub', 'primary', 29, { vicon: 'plus', color: BLUE }),
        button('addToken', X + 544, B - BTN_H, 360, BTN_H, 'Add token', 'outline', 29, { vicon: 'plus' })
    ]);
    const QR = Math.min(B - HEAD - 10, 520);
    const login = screen('login', 3, [
        back(),
        title('Sign in with GitHub', titleX),
        el('qr', 'qr', X, HEAD + 10, QR, QR, { text: '' }),
        text('code', X + QR + 40, HEAD + 36, CW - QR - 40, 94, '', 80, 'bold'),
        text('url', X + QR + 40, HEAD + 150, CW - QR - 40, 34, '', 27, 'label', DIM),
        text('status', X + QR + 40, HEAD + 200, CW - QR - 40, 34, '', 27, 'label', DIM),
        button('cancel', X + QR + 40, HEAD + 270, 360, BTN_H, 'Cancel', 'outline', 29)
    ]);
    const PQR = Math.min(B - M, 560);
    const phoneW = CW - PQR - 40;
    const phone = screen('phone', 3, [
        back(),
        title('Phone access', titleX),
        list('toggleRow', X, HEAD + 14, phoneW, LIST.rowH),
        text('url', X, HEAD + 124, phoneW, 130, '', 26, 'label', DIM, { wrap: true }),
        text('error', X, HEAD + 264, phoneW, 130, '', 26, 'label', AMBER, { wrap: true }),
        el('qr', 'qr', R - PQR, M, PQR, PQR, { text: '' })
    ]);
    // text typed on the drawn keyboard: the text box under the title, the keyboard below
    const FIELD_H = 64;
    const keysY = HEAD + 14 + FIELD_H + 16;
    const type = screen('type', 3, [
        back(),
        title('', titleX),
        el('field', 'field', X, HEAD + 14, CW, FIELD_H, { text: '', caret: true, focus: true, size: 30 }),
        el('keyboard', 'keyboard', X, keysY, CW, B - keysY, { shift: false })
    ]);
    const prefer = screen('prefer', 3, [
        back(),
        title('Preferred connection', titleX),
        status('status', R - 420, 420),
        list('list', X, HEAD + 14, Math.min(1100, CW), 4 * LIST.rowH, { empty: '' }),
        list('usbPhone', X, HEAD + 14 + 4 * LIST.rowH + 8, Math.min(1100, CW), LIST.rowH, { empty: '' })
    ]);
    const proxyW = Math.min(1100, CW);
    const dns = screen('dns', 3, [
        back(),
        title('DNS', titleX),
        status('status', titleX + 200, CW - 300),
        list('rows', X, HEAD + 14, proxyW, B - HEAD - 14, { empty: '', rowH: Math.floor((B - HEAD - 14) / 6) })
    ]);
    const proxy = screen('proxy', 3, [
        back(),
        title('Proxy', titleX),
        list('rows', X, HEAD + 14, proxyW, 2 * LIST.rowH, { empty: '' }),
        text('error', X, HEAD + 14 + 2 * LIST.rowH + 20, proxyW, 130, '', 26, 'label', AMBER, { wrap: true })
    ]);
    const aboutY = HEAD + 14 + LIST.rowH + 20;
    const stats = screen('stats', 3, [
        back(),
        title('Usage statistics', titleX),
        list('rows', X, HEAD + 14, proxyW, LIST.rowH, { empty: '' }),
        text('about', X, aboutY, CW, B - aboutY, '', 25, 'label', TEXT, { wrap: true })
    ]);
    return { design: { w: W, h: H }, screens: [store, app, confirm, installed, source, offer, accounts, login, phone, type,
        prefer, dns, proxy, stats].concat(management(X, M, CW, B - M, nav(0), false)) };
}

/* The same controls in the short page box and the wide app area. */
function management(x, y, w, h, nav, wide) {
    const gap = wide ? 22 : 16;
    const head = wide ? 96 : 78;
    const size = wide ? 40 : 30;
    const sub = wide ? 31 : 24;
    const title = wide ? 64 : 48;
    const top = y + head + gap;
    const body = y + h - top;
    const right = x + w;
    const page = (name, sel, controls) => ({ kind: 'gpu', name, theme: 'm_tricolour', bg: 'theme',
        components: [Object.assign({}, nav, { opts: Object.assign({}, nav.opts, { sel }) })].concat(controls) });
    const heading = (label, back) => text('title', x + (back ? head + gap : 0), y + (head - title) / 2, w * 0.6, title + 10, label, title, 'bold');
    const back = () => button('back', x, y, head, head, '', 'round', size, { vicon: 'back', color: '#f4f7fb' });
    const list = (name, left, t, width, height, count) => el(name, 'appList', left, t, width, height,
        { items: [], empty: '', rowH: Math.floor(height / count), titleSize: size, subSize: sub, ctlK: wide ? 1 : 0.85 });
    const action = (name, width) => button(name, right - width, y, width, head, '', 'tinted', size - 2);
    const note = (left, end) => text('note', left, y + (head - sub) / 2, end - left, sub + 8, '', sub, 'label', AMBER, { after: 'title' });
    const left = Math.round(w * 0.54);
    const rx = x + left + gap;
    const rw = right - rx;
    const sources = page('sources', 2, [
        heading('Sources'), note(x + 4.5 * title, right - rw * 0.57 - gap),
        action('addRepo', rw * 0.57),
        el('repos', 'appGrid', x - 8, top, w + 16, body, { cards: true, cols: 2, tileH: Math.floor(body / 3), titleSize: size, subSize: sub })
    ]);

    const hero = Math.round((body - gap * 2) * 0.43);
    const shortcuts = Math.round((body - gap * 2) * 0.32);
    const half = (left - gap) / 2;
    const row = Math.floor((body - gap * 4) / 5);
    const setting = (name, leftEdge, t, width, height) => button(name, leftEdge, t, width, height, '', 'setting', size, { subSize: sub });
    const settings = page('settings', 3, [
        heading('Settings'), note(x + 4.5 * title, right - rw * 0.5 - gap),
        setting('wifi', x, top, left, hero),
        setting('accounts', x, top + hero + gap, half, shortcuts),
        setting('phone', x + half + gap, top + hero + gap, half, shortcuts),
        setting('network', x, top + hero + shortcuts + 2 * gap, left, body - hero - shortcuts - 2 * gap),
        setting('storage', rx, top, rw, row),
        setting('stats', rx, top + row + gap, rw, row),
        setting('system', rx, top + 2 * (row + gap), rw, row),
        setting('logs', rx, top + 3 * (row + gap), rw, row),
        action('checkNow', rw * 0.5),
        button('restart', rx, top + 4 * (row + gap), rw, row, '', 'outline', size, { vicon: 'power' })
    ]);
    const line = body / 6;
    const storage = page('storage', 3, [back(), heading('Storage', true)]);
    const column = w * 0.29;
    ['dataTitle', 'systemTitle'].forEach((name, i) => {
        storage.components.push(text(name, right - (2 - i) * column, top, column, line, '', size, 'bold', TEXT, { align: 'right' }));
    });
    [['available', 'Available'], ['used', 'Used'], ['reserved', 'Reserved'], ['files', 'Free file slots']].forEach(([name, label], i) => {
        const t = top + (i + 1) * line;
        storage.components.push(text(name + 'Label', x, t, w - 2 * column, line, label, size, 'label', DIM),
            text(name, right - 2 * column, t, column, line, '', size + 4, 'bold', TEXT, { align: 'right' }),
            text('system_' + name, right - column, t, column, line, '', size + 4, 'bold', TEXT, { align: 'right' }));
    });
    [['ids', 'Free app IDs'], ['held', 'Unregistered IDs']].forEach(([name, label], i) => {
        const edge = i ? rx : x;
        const width = i ? rw : left - 5 * gap;
        storage.components.push(text(name + 'Label', edge, top + 5 * line, width * 0.67, line, label, sub, 'label', DIM),
            text(name, edge + width * 0.67, top + 5 * line, width * 0.33, line, '', size, 'bold', TEXT, { align: 'right' }));
    });
    const system = page('system', 3, [
        back(), heading('System information', true),
        text('unit', x, top + gap, w, body * 0.35, '', size + 8, 'bold', TEXT, { wrap: true }),
        text('versions', x, top + body * 0.4, w, body * 0.6, '', size, 'label', DIM, { wrap: true })
    ]);
    const network = page('network', 3, [
        back(), heading('Network options', true), list('rows', x, top, w, body, 4)
    ]);

    const edit = page('edit', 2, [
        back(), heading('Edit source', true), note(x + head + 7 * title, right), list('rows', x, top, w, body, 4)
    ]);

    const bar = Math.round(body * 0.23);
    const wifi = page('wifi', 3, [
        back(), heading('Wi-Fi', true),
        text('subtitle', x + head + 3.4 * title, y + (head - sub) / 2, w * 0.35, sub + 8, '', sub, 'label', DIM, { after: 'title' }),
        text('state', x + w * 0.55, y + 3, w * 0.45, size + 6, '', size, 'bold', TEXT, { align: 'right' }),
        text('info', x + w * 0.5, y + head - sub - 4, w / 2, sub + 4, '', sub, 'label', DIM, { align: 'right' }),
        button('power', x, top, w * 0.31, bar - gap, '', 'outline', size),
        list('allow5', x + w * 0.31 + gap, top, w * 0.51 - 2 * gap, bar, 1),
        button('scan', x + w * 0.82, top, w * 0.18, bar - gap, '', 'tinted', size),
        text('note', x, top + bar, w, sub * 2.5, '', sub, 'label', AMBER, { wrap: true }),
        list('networks', x, top + bar, w, body - bar, 4)
    ]);
    const pick = page('pick', 2, [
        back(), text('title', x + head + gap, y + (head - size) / 2, w - head - gap, size + 8, '', size, 'bold'),
        list('list', x, top, w, body, 3),
        text('status', x, top, w, body / 2, '', size, 'label', AMBER, { wrap: true }),
        button('signIn', x, y + h - head, left, head, 'Sign in with GitHub', 'primary', size),
        button('addToken', rx, y + h - head, rw, head, 'Add token', 'outline', size),
        button('retry', x, y + h - head, left, head, 'Try again', 'outline', size)
    ]);
    const branches = page('branches', 2, [
        back(), text('title', x + head + gap, y + (head - size) / 2, w - head - rw * 0.75 - 2 * gap, size + 8, '', size, 'bold'),
        action('search', rw * 0.75),
        list('list', x, top, w, body - head - gap, 4),
        button('prev', x, y + h - head, (w - gap) / 2, head, '', 'tinted', size),
        button('next', x + (w + gap) / 2, y + h - head, (w - gap) / 2, head, '', 'tinted', size)
    ]);
    return [sources, settings, network, storage, system, wifi, pick, branches, edit];
}


module.exports = { compact, management };
