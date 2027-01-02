'use strict';
// The iDrive 8 design. Compact layouts supply their own bounds.
const DESIGN = { w: 2880, h: 960 };
const APP_AREA = { x: 0, y: 76, w: 2880, h: 764 };

const DEFAULTS = {
    text: { text: 'Hello', size: 48, font: 'label', align: 'left', color: 'text', wrap: false },
    rect: { color: 'panelTop', radius: 16 },
    tabs: { items: 'Comfort,Cluster,Lighting,Multimedia', sel: 0, style: 'joined', size: 0 },
    field: { text: 'Turn on the fog lights', label: '', caret: false, focus: false, align: 'left', size: 0 },
    progress: { label: 'Recording storage', right: 'Free 82 GB', sub: 'USB · 128 GB', min: 0, max: 100, value: 36, percent: true, size: 0 },
    appIcon: { icon: '', vicon: 'gauge', letter: '', kind: 'app', colors: '#ff4b55,#a8101c', badge: '', progress: -1 },
    appGrid: { cols: 5, tileH: 274, top: 0, empty: 'No apps' },
    appList: { rowH: 120, top: 0, empty: 'Nothing here' },
    chips: { align: 'left' },
    sideNav: { sel: 0 },
    vbutton: { text: 'Install', vicon: 'arrowDown', style: 'primary', disabled: false, size: 0 },
    keyboard: { shift: false, layout: 'url', go: 'Next', symbols: false, sym: false },
    qr: { text: '' },
    sheet: { dim: 0.55, radius: 32 }
};

module.exports = { DESIGN, APP_AREA, DEFAULTS };
