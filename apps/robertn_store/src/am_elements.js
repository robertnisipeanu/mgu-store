'use strict';
// Renderer screen geometry (iDrive 7 / iDrive 8) and element option defaults for the Store's element types.
const TARGETS = {
    id8: { w: 2880, h: 960, app: { x: 0, y: 76, w: 2880, h: 764 } },
    id7: { w: 1920, h: 720, app: { x: 84, y: 76, w: 1836, h: 520 } },
};

const DESIGN = { w: 2880, h: 960 };
const viewScale = (id) => { const t = TARGETS[id] || TARGETS.id8; return Math.min(t.w / DESIGN.w, t.h / DESIGN.h); };
// head unit's app area in design pixels
const appArea = (id) => {
    const a = (TARGETS[id] || TARGETS.id8).app, s = viewScale(id);
    return { x: a.x / s, y: a.y / s, w: a.w / s, h: a.h / s };
};

const F = (key, kind, def) => ({ key, kind, def });
const SIZE = F('size', 'int', 0);

const ELEMENTS = {
    text: { fields: [F('text', 'text', 'Hello'), F('size', 'int', 48), F('font', 'select', 'label'),
        F('align', 'select', 'left'), F('color', 'color', 'text'), F('wrap', 'bool', false)] },
    rect: { fields: [F('color', 'color', 'panelTop'), F('radius', 'num', 16)] },
    tabs: { fields: [F('items', 'text', 'Comfort,Cluster,Lighting,Multimedia'), F('sel', 'int', 0),
        F('style', 'select', 'joined'), SIZE, F('color', 'color', '')] },
    field: { fields: [F('text', 'text', 'Turn on the fog lights'), F('label', 'text', ''), F('caret', 'bool', false),
        F('focus', 'bool', false), F('align', 'select', 'left'), SIZE] },
    progress: { fields: [F('label', 'text', 'Recording storage'), F('right', 'text', 'Free 82 GB'),
        F('sub', 'text', 'USB · 128 GB'), F('min', 'num', 0), F('max', 'num', 100), F('value', 'num', 36),
        F('percent', 'bool', true), SIZE, F('color', 'color', '')] },
    appIcon: { fields: [F('icon', 'text', ''), F('vicon', 'vicon', 'gauge'), F('letter', 'text', ''),
        F('kind', 'select', 'app'), F('colors', 'text', '#ff4b55,#a8101c'), F('badge', 'select', ''), F('progress', 'num', -1)] },
    appGrid: { fields: [F('items', 'lines',
        'Car Data, Update 1.1.4, gauge, #ff4b55\nFault Codes, Installed, wrench, #ffc24d\nDrag Timer, 1.1.2 · 0.9 MB, stopwatch, #5fb4ff'),
    F('cols', 'int', 5), F('tileH', 'int', 274), F('top', 'int', 0), F('empty', 'text', 'No apps')] },
    appList: { fields: [F('items', 'lines',
        'Car Data, 1.1.3 → 1.1.4, chip:Update, gauge\nFault Codes, 1.1.1, chevron, wrench'),
    F('rowH', 'int', 120), F('top', 'int', 0), F('empty', 'text', 'Nothing here')] },
    chips: { fields: [F('items', 'text', 'Version 1.1.4|text; 0.9 MB|text; App|#3d9bff'), F('align', 'select', 'left')] },
    sideNav: { fields: [F('items', 'lines', 'Store, grid\nInstalled, check, 2\nUSB, usb\nSettings, gear'), F('sel', 'int', 0)] },
    vbutton: { fields: [F('text', 'text', 'Install'), F('vicon', 'vicon', 'arrowDown'), F('style', 'select', 'primary'),
        F('color', 'color', ''), F('disabled', 'bool', false), SIZE] },
    keyboard: { fields: [F('shift', 'bool', false), F('layout', 'select', 'url'), F('go', 'text', 'Next'),
        F('symbols', 'bool', false), F('sym', 'bool', false)] },
    qr: { fields: [F('text', 'text', '')] },
    sheet: { fields: [F('dim', 'num', 0.55), F('radius', 'num', 32)] },
};

// reduce, not Object.fromEntries: runs in apps on the car (Node 8)
const defaults = (type) => ELEMENTS[type].fields.reduce((o, f) => { o[f.key] = f.def; return o; }, {});

module.exports = { DESIGN, appArea, ELEMENTS, defaults };
