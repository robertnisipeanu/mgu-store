
(function () {
'use strict';
var KEY = 'mgu-web-token';
var $ = function (id) { return document.getElementById(id); };
var m = /^#t=([0-9a-f]+)$/.exec(location.hash);
var token = m ? m[1] : null;
try {
  if (m) { sessionStorage.setItem(KEY, m[1]); } else { token = sessionStorage.getItem(KEY); }
} catch (e) { /* private mode: the token lives in this page only */ }

var PHASE = { download: 'Downloading', verify: 'Verifying', install: 'Installing', check: 'Checking', build: 'Building' };
var SOURCE_STATE = { ok: 'Up to date', checking: 'Checking', error: 'Failed', 'auth-needed': 'Sign-in needed', offline: 'Offline' };
var PALETTE = [['#2d7fd6', '#16588e'], ['#ff4b55', '#a8101c'], ['#ffc24d', '#c77700'], ['#5fb4ff', '#1f5fd0'],
  ['#b48cff', '#6a3fd0'], ['#36e0c0', '#118c78'], ['#5be38e', '#1f9a52'], ['#ff8a4c', '#c4501a']];
var ICONS = {
  installed: 'M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  next: 'M9 5l7 7-7 7',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4v4.5H15',
  wifi: 'M2.5 9a14 14 0 0 1 19 0M5.5 12.3a9.5 9.5 0 0 1 13 0M8.7 15.6a5 5 0 0 1 6.6 0M12 19h.01',
  source: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  account: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20a7.5 7.5 0 0 1 15 0',
  route: 'M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 16V10a4 4 0 0 1 4-4h6M18 8v6a4 4 0 0 1-4 4H8',
  proxy: 'M12 3l7.5 3v5.5c0 4.4-3.2 8.2-7.5 9.5-4.3-1.3-7.5-5.1-7.5-9.5V6z',
  logs: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6',
  stats: 'M5 20v-7M12 20V5M19 20v-10',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.5 12h17M12 3c2.8 3.2 2.8 14.8 0 18M12 3c-2.8 3.2-2.8 14.8 0 18',
  usb: 'M9 2h6v5H9zM7 7h10v9a5 5 0 0 1-10 0zM12 21v1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v10h-13z',
  phone: 'M8 2.5h8a1 1 0 0 1 1 1v17a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1zM11 18.5h2'
};
var st = null;

/* ---- plumbing ---- */

function api(method, path, body) {
  var headers = { Authorization: 'Bearer ' + token };
  if (body) { headers['Content-Type'] = 'application/json'; }
  return fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
    .then(function (r) {
      if (r.status === 401) { locked(); throw new Error(''); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { throw new Error(j.error || ('HTTP ' + r.status)); }
        return j;
      });
    });
}
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) { e.className = cls; }
  if (text !== undefined && text !== null && text !== '') { e.textContent = String(text); }
  return e;
}
function add(parent) {
  for (var i = 1; i < arguments.length; i++) { if (arguments[i]) { parent.appendChild(arguments[i]); } }
  return parent;
}
function svg(name, cls) {
  var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'i' + (cls ? ' ' + cls : ''));
  s.setAttribute('aria-hidden', 'true');
  var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  s.appendChild(p);
  return s;
}
function button(label, fn, cls) {
  var b = el('button', cls || 'btn', label);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
/* A request to the updater: its answer, or null once its refusal is shown. */
function op(body) {
  showError('');
  return api('POST', '/api/op', body).then(function (j) {
    poll();
    return j;
  }, function (e) {
    if (e.message) { showError(e.message); }
    return null;
  });
}
function showError(msg) {
  var box = $('sheet').hidden ? $('err') : $('sheetErr');
  box.textContent = msg;
  box.hidden = !msg;
}
var last = {};
function changed(key, value) {
  var s = JSON.stringify(value);
  if (last[key] === s) { return false; }
  last[key] = s;
  return true;
}
function clock(ms) {
  var d = new Date(ms);
  return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
}
function size(b) { return !b ? '' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

/* ---- sheets: confirm steps and the Wi-Fi password ---- */

/* o: title, text, input (placeholder), buttons [{ label, cls, run(input) -> promise of truthy to close }]. */
function ask(o) {
  $('sheetTitle').textContent = o.title;
  $('sheetText').textContent = o.text || '';
  $('sheetText').hidden = !o.text;
  var input = $('sheetInput');
  input.value = '';
  input.hidden = !o.input;
  input.placeholder = o.input || '';
  $('sheetErr').hidden = true;
  var box = $('sheetBtns');
  box.textContent = '';
  var first = null;
  o.buttons.forEach(function (b) {
    var btn = button(b.label, function () {
      btn.disabled = true;
      Promise.resolve(b.run(input.value)).then(function (ok) {
        btn.disabled = false;
        if (ok) { closeSheet(); }
      });
    }, 'btn wide ' + (b.cls || 'primary'));
    first = first || btn;
    box.appendChild(btn);
  });
  $('sheetForm').onsubmit = function (ev) {
    ev.preventDefault();
    if (o.input && !first.disabled) { first.onclick(); }
  };
  box.appendChild(button('Cancel', closeSheet, 'btn wide plain'));
  $('sheet').hidden = false;
  $('sheet').className = 'sheet-wrap';
  setTimeout(function () { $('sheet').className = 'sheet-wrap open'; }, 10);
  if (o.input) { input.focus(); }
}
function closeSheet() { $('sheet').hidden = true; }
$('sheetShade').onclick = closeSheet;

/* A control shows what was asked of it until the state says so (or for
 * 10 s), then what the state says; a refused request shows the state. */
var asked = {};
function shown(id, value) {
  var a = asked[id];
  if (a && (a.value === value || Date.now() > a.until)) { delete asked[id]; }
  return asked[id] ? asked[id].value : value;
}
function send(id, value, request) {
  asked[id] = { value: value, until: Date.now() + 10000 };
  op(request).then(function (j) {
    if (!j) { delete asked[id]; }
    update();
  });
}
function switchRow(id, icon, label, sub, on, request) {
  var row = el('label', 'row');
  add(row, add(el('span', 'glyph'), svg(icon)));
  var input = el('input', 'switch');
  input.type = 'checkbox';
  input.id = id;
  input.checked = shown(id, !!on);
  input.onchange = function () { send(id, input.checked, request(input.checked)); };
  add(row, add(el('span', 'txt'), el('span', 't', label), sub ? el('span', 's', sub) : null), input);
  return row;
}

/* ---- the apps and tools (as the Store's store_view.js) ---- */

function notForUnit(c) { return c.compat === 'no' && (c.status === 'update' || c.status === 'available'); }
function listed(c) { return c.compat !== 'no' || !!c.installed; }
function startPending(c) {
  return c.nextStart !== undefined ? c.nextStart === 'install'
    : !!c.pendingReboot && c.kind === 'app' && (c.status === 'update' || c.status === 'available');
}
function isBusy(c, busy) { return !!(busy && busy.id === c.id); }
function setupable(c, busy, retry) {
  return !!c.installed && !!c.needsSetup && c.status !== 'update' && (retry || !c.error) && !c.queued && !c.blocked && c.compat !== 'no' && !isBusy(c, busy);
}
function removable(c, busy) {
  return c.uninstallable === true && (!!c.installed || c.nextStart === 'install' || !!c.applyFailed) &&
    c.nextStart !== 'remove' && !c.queued && !isBusy(c, busy);
}
function undoable(c, busy) {
  return typeof c.previous === 'string' && !!c.previous && !!c.installed && !c.queued && !c.pendingReboot && !c.nextStart && !isBusy(c, busy);
}
function rowAction(c, busy) {
  if (isBusy(c, busy) || c.queued) { return null; }
  if (c.error && c.applyFailed === 'remove') { return null; }
  if (c.error && setupable(c, busy, true)) { return 'setup'; }
  if (!notForUnit(c) && !c.blocked && (((c.status === 'update' || c.status === 'available') && !startPending(c)) || c.error)) { return 'install'; }
  return setupable(c, busy) ? 'setup' : null;
}
function percent(b) { return b.total ? Math.min(100, Math.floor((100 * b.progress) / b.total)) : 0; }
function target(c) { return c.revision && c.version === c.installed ? c.revision : c.version; }
/* What the row says about the component: [text, tone]. */
function rowState(c, busy) {
  if (isBusy(c, busy)) { return [busy.phase === 'download' ? 'Downloading ' + percent(busy) + '%' : PHASE[busy.phase] || 'Installing', 'blue']; }
  if (c.queued) { return ['Waiting', 'amber']; }
  if (notForUnit(c)) { return ['Not for this head unit', 'amber']; }
  if (c.blocked) { return c.installed ? ['Installed ' + c.installed, ''] : ['Not installable', 'amber']; }
  if (c.error) { return ['Failed', 'red']; }
  if (startPending(c)) { return ['Restart pending', 'amber']; }
  if (c.installed && c.repair && c.status !== 'update') { return ['Not working', 'amber']; }
  if (setupable(c, busy)) { return ['Needs setup', 'amber']; }
  if (c.status === 'update') { return [c.installed + ' → ' + target(c), 'blue']; }
  if (c.status === 'available') { return [c.version, '']; }
  return [c.pendingReboot ? 'Restart pending' : c.installed, c.pendingReboot ? 'amber' : ''];
}
function actionLabel(c, act) {
  return act === 'setup' ? 'Set up' : c.error ? 'Retry' : c.installed ? 'Update' : 'Install';
}
function runAction(c, act) {
  return op(act === 'setup' ? { op: 'setup', id: c.id } : { op: 'install', id: c.id });
}
function titleOf(c) { return c.title || c.id; }
function isTool(c) { return c.kind !== 'app'; }
function sourceOf(c) { return ((st && st.sources) || []).filter(function (s) { return s.id === c.source; })[0] || null; }
/* Where a source's components come from, as the Store shows it: a repo's owner, an address's host, a stick's label. */
function sourceAuthor(s) {
  var label = String(s.label || s.id);
  if (s.usb || s.type === 'usb') { return label; }
  if (/^https:\/\//.test(label)) { return label.replace(/^https:\/\/([^\/]+).*$/, '$1'); }
  return label.indexOf('/') > 0 ? label.slice(0, label.indexOf('/')) : label;
}
function byLine(c) {
  var s = sourceOf(c);
  return c.author || (s ? sourceAuthor(s) : c.from || c.source || '');
}
function comps() { return ((st && st.components) || []).filter(listed); }
function find(id) { return ((st && st.components) || []).filter(function (c) { return c.id === id; })[0] || null; }

/* Icons: the component's own picture (fetched once per file), else its letter on its colour. */
var pictures = {};
function picture(c, img) {
  var key = c.id + '\n' + c.icon;
  var p = pictures[key];
  if (!p) {
    p = pictures[key] = { url: null, waiting: [] };
    fetch('/api/icon?id=' + encodeURIComponent(c.id), { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (b) {
        p.url = b ? URL.createObjectURL(b) : '';
        p.waiting.forEach(function (i) { paint(i); });
        p.waiting = [];
      }, function () { p.url = ''; });
  }
  var paint = function (i) {
    if (p.url) { i.src = p.url; }
  };
  if (p.url === null) { p.waiting.push(img); } else { paint(img); }
}
function colors(id) {
  var h = 0;
  for (var i = 0; i < String(id).length; i++) { h = (h * 31 + String(id).charCodeAt(i)) >>> 0; }
  return PALETTE[h % PALETTE.length];
}
/* The component's icon, size px, with the running install's progress around it. */
function iconEl(c, px, busy) {
  var box = el('span', 'ico' + (isTool(c) ? ' tool' : ''));
  box.style.width = box.style.height = px + 'px';
  var tile = el('span', 'tile');
  var col = colors(c.id);
  tile.style.background = 'linear-gradient(145deg,' + col[0] + ',' + col[1] + ')';
  tile.style.fontSize = Math.round(px * 0.42) + 'px';
  tile.textContent = String(titleOf(c)).charAt(0).toUpperCase();
  box.appendChild(tile);
  if (c.icon) {
    var img = el('img');
    img.alt = '';
    tile.appendChild(img);
    picture(c, img);
  }
  if (isBusy(c, busy) || c.queued) {
    // the ring follows the tile's shape, 5 px outside it; pathLength 100 makes the dash a percentage
    var k = 100 / (px + 10);
    var ns = 'http://www.w3.org/2000/svg';
    var ring = document.createElementNS(ns, 'svg');
    ring.setAttribute('viewBox', '0 0 100 100');
    var spin = !c.queued && !(busy.phase === 'download' && busy.total);
    ring.setAttribute('class', 'ring' + (c.queued ? ' queued' : spin ? ' spin' : ''));
    ring.setAttribute('stroke-width', (3 * k).toFixed(2));
    var shape = function (cls) {
      var e;
      if (isTool(c)) {
        e = document.createElementNS(ns, 'circle');
        e.setAttribute('cx', '50');
        e.setAttribute('cy', '50');
        e.setAttribute('r', (50 - 2.5 * k).toFixed(2));
        e.setAttribute('transform', 'rotate(-90 50 50)');
      } else {
        e = document.createElementNS(ns, 'rect');
        e.setAttribute('x', (2.5 * k).toFixed(2));
        e.setAttribute('y', (2.5 * k).toFixed(2));
        e.setAttribute('width', (100 - 5 * k).toFixed(2));
        e.setAttribute('height', (100 - 5 * k).toFixed(2));
        e.setAttribute('rx', ((0.23 * px + 2.5) * k).toFixed(2));
      }
      e.setAttribute('pathLength', '100');
      e.setAttribute('class', cls);
      return e;
    };
    var arc = shape('arc');
    var part = c.queued ? 0 : spin ? 25 : percent(busy);
    arc.setAttribute('stroke-dasharray', part + ' 100');
    add(ring, shape('track'), arc);
    box.appendChild(ring);
  }
  return box;
}

function confirmRemove(c) {
  var all = (st && st.components) || [];
  var tools = (Array.isArray(c.requiredAlone) ? c.requiredAlone : []).map(function (id) {
    return all.filter(function (x) { return x.id === id && x.installed; })[0];
  }).filter(Boolean);
  var buttons = [{ label: 'Remove', cls: 'danger', run: function () { return op({ op: 'uninstall', id: c.id }); } }];
  if (tools.length) {
    buttons.push({ label: 'Remove all', cls: 'quiet', run: function () {
      return op({ op: 'uninstall', id: c.id, tools: tools.map(function (t) { return t.id; }) });
    } });
  }
  ask({ title: 'Remove ' + titleOf(c) + (c.installed ? ' ' + c.installed : '') + '?', buttons: buttons,
    text: tools.length ? 'Tools only it uses: ' + tools.map(function (t) { return titleOf(t) + ' ' + t.installed; }).join(', ') : '' });
}
function confirmUndo(c) {
  ask({ title: 'Back to ' + titleOf(c) + ' ' + c.previous + '?', buttons: [{ label: 'Undo update', run: function () { return op({ op: 'rollback', id: c.id }); } }] });
}

/* A component's row: icon, name, state, and its one action. */
function compRow(c, busy) {
  var row = el('div', 'row link comp');
  row.onclick = function () { go('app', c.id); };
  var s = rowState(c, busy);
  add(row, iconEl(c, 48, busy),
    add(el('span', 'txt'), el('span', 't', titleOf(c)), add(el('span', 's'), s[1] ? el('span', 'tone ' + s[1], s[0]) : el('span', null, s[0]),
      byLine(c) ? el('span', null, ' · ' + byLine(c)) : null)));
  var act = rowAction(c, busy);
  if (act) {
    var b = button(actionLabel(c, act), function (ev) {
      ev.stopPropagation();
      runAction(c, act);
    }, 'pill' + (c.status === 'update' || c.error ? ' primary' : ''));
    row.appendChild(b);
  } else {
    row.appendChild(svg('next', 'chev'));
  }
  return row;
}
function list(rows, empty) {
  var box = el('div', 'list');
  rows.forEach(function (r) { box.appendChild(r); });
  if (!rows.length) { box.appendChild(el('div', 'empty', empty)); }
  return box;
}

function statusLine(s) {
  if (s.rebooting) { return ['Restarting', 'amber']; }
  if (s.safeMode) { return ['Safe mode', 'amber']; }
  var c = s.catalog || {};
  if (c.checking) { return ['Checking for updates', 'blue']; }
  var checked = c.checkedAt ? 'checked ' + clock(c.checkedAt) : 'not checked yet';
  if (!s.online) { return ['Offline, ' + checked, 'amber']; }
  if (c.error) { return ['Check failed: ' + c.error, 'red']; }
  // counted as the Store counts them: the running and waiting ones too
  var n = comps().filter(function (x) { return x.status === 'update' && !notForUnit(x) && !x.blocked && !startPending(x); }).length;
  return [(n ? plural(n, 'update') : 'Up to date') + ', ' + checked, n ? 'blue' : ''];
}
function updates() {
  var busy = st && st.busy;
  return comps().filter(function (c) { return c.installed && c.status === 'update' && rowAction(c, busy) === 'install'; });
}

/* ---- pages ---- */

/* Each page builds its fixed parts when it opens (so its forms keep what is
 * typed while it is open) and fills its changing parts from the state. */
var pages = {};
var route = { name: 'store', id: null };
var page = null;

function header(title, withCheck) {
  var h = el('div', 'head');
  add(h, add(el('div', 'grow'), el('h1', null, title), withCheck ? el('div', 'status', '') : null));
  if (withCheck) {
    var b = button('', function () { op({ op: 'check' }); }, 'icon-btn check');
    b.setAttribute('aria-label', 'Check for updates');
    b.appendChild(svg('refresh'));
    h.appendChild(b);
  }
  return h;
}
function fillHeader(root) {
  var line = statusLine(st);
  var status = root.firstChild.firstChild.lastChild;
  status.textContent = line[0];
  status.className = 'status ' + line[1];
  var check = root.firstChild.lastChild;
  if (check && check.tagName === 'BUTTON') {
    check.disabled = !!(st.catalog && st.catalog.checking) || !st.online;
    check.className = 'icon-btn check' + (st.catalog && st.catalog.checking ? ' busy' : '');
  }
}

var filter = 'all';
pages.store = {
  title: 'Store',
  build: function (root) {
    root.appendChild(header('Store', true));
    var seg = el('div', 'seg');
    [['all', 'All'], ['app', 'Apps'], ['tool', 'Tools']].forEach(function (f) {
      var b = button(f[1], function () { filter = f[0]; last.store = null; update(); }, 'seg-btn');
      b.setAttribute('data-f', f[0]);
      seg.appendChild(b);
    });
    root.appendChild(seg);
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    fillHeader(root);
    var seg = root.children[1];
    for (var i = 0; i < seg.children.length; i++) {
      seg.children[i].className = 'seg-btn' + (seg.children[i].getAttribute('data-f') === filter ? ' on' : '');
    }
    if (!changed('store', [filter, comps(), st.busy || null, st.sources || []])) { return; }
    var busy = st.busy;
    var all = comps().filter(function (c) { return filter === 'all' || (filter === 'tool') === isTool(c); });
    var fresh = all.filter(function (c) { return !c.installed; });
    var have = all.filter(function (c) { return c.installed; });
    var slot = root.children[2];
    slot.textContent = '';
    add(slot, el('h2', null, 'Available'), list(fresh.map(function (c) { return compRow(c, busy); }), 'Everything here is installed'),
      el('h2', null, 'Installed'), list(have.map(function (c) { return compRow(c, busy); }), 'Nothing installed'));
  }
};
pages.installed = {
  title: 'Installed',
  build: function (root) {
    root.appendChild(header('Installed', true));
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    fillHeader(root);
    if (!changed('installed', [comps(), st.busy || null, st.sources || []])) { return; }
    var busy = st.busy;
    var have = comps().filter(function (c) { return c.installed; });
    var slot = root.children[1];
    slot.textContent = '';
    var ups = updates();
    if (comps().some(function (c) { return c.cancellable; })) {
      slot.appendChild(button('Cancel all', function () { return op({ op: 'cancel', all: true }); }, 'btn wide quiet'));
    } else if (ups.length) {
      slot.appendChild(button('Update all (' + ups.length + ')', function () {
        // the Store's own update last: it closes the Store
        return op({ op: 'update-all', ids: ups.filter(function (c) { return c.id !== 'robertn_store'; })
          .concat(ups.filter(function (c) { return c.id === 'robertn_store'; })).map(function (c) { return c.id; }) });
      }, 'btn wide primary'));
    }
    add(slot, el('h2', null, 'Apps'), list(have.filter(function (c) { return !isTool(c); }).map(function (c) { return compRow(c, busy); }), 'No apps installed'),
      el('h2', null, 'Head-unit tools'), list(have.filter(isTool).map(function (c) { return compRow(c, busy); }), 'No tools installed'));
  }
};
pages.app = {
  title: '',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var c = find(route.id);
    var busy = st.busy;
    if (!changed('app', [c, busy && busy.id === route.id ? busy : null, st.sources || []])) { return; }
    var slot = root.firstChild;
    slot.textContent = '';
    if (!c) {
      slot.appendChild(el('div', 'empty', 'No longer listed'));
      return;
    }
    $('barTitle').textContent = titleOf(c);
    var s = sourceOf(c);
    var hero = add(el('div', 'hero'), iconEl(c, 96, busy),
      add(el('div', 'grow'), el('h1', null, titleOf(c)), el('div', 'by', [byLine(c), isTool(c) ? 'Head-unit tool' : 'App'].filter(Boolean).join(' · '))));
    slot.appendChild(hero);
    var acts = el('div', 'acts');
    var act = rowAction(c, busy);
    if (isBusy(c, busy)) {
      var bar = el('div', 'progress');
      var fill = el('span');
      fill.style.width = (busy.phase === 'download' && busy.total ? percent(busy) : 100) + '%';
      bar.appendChild(fill);
      add(acts, add(el('div', 'busyline'), el('span', null, PHASE[busy.phase] || 'Installing'),
        el('span', 'num', busy.phase === 'download' && busy.total ? size(busy.progress) + ' of ' + size(busy.total) : '')), bar);
    } else if (c.queued) {
      acts.appendChild(el('div', 'busyline', 'Waiting'));
    }
    if (act) { acts.appendChild(button(actionLabel(c, act) + (act === 'install' && !c.error ? ' ' + target(c) : ''), function () { runAction(c, act); }, 'btn wide primary')); }
    if (c.cancellable) { acts.appendChild(button('Cancel', function () { return op({ op: 'cancel', id: c.id }); }, 'btn wide quiet')); }
    if (undoable(c, busy)) { acts.appendChild(button('Undo update', function () { confirmUndo(c); }, 'btn wide quiet')); }
    if (removable(c, busy)) { acts.appendChild(button('Remove', function () { confirmRemove(c); }, 'btn wide quiet danger-text')); }
    if (acts.firstChild) { slot.appendChild(acts); }
    if (c.error && !isBusy(c, busy)) { slot.appendChild(el('div', 'note red', c.error)); }
    var notes = [];
    if (notForUnit(c)) { notes.push('Not for this head unit'); }
    if (c.blocked) { notes.push(c.blocked); }
    if (setupable(c, busy)) { notes.push('Needs setup'); } else if (c.pendingReboot) { notes.push('Restart the head unit to finish'); }
    if (c.problem) { notes.push(c.problem); }
    notes.forEach(function (n) { slot.appendChild(el('div', 'note amber', n)); });
    if (c.description) { slot.appendChild(el('p', 'desc', c.description)); }
    var facts = [['Installed', c.installed || 'No'], ['Available', c.status === 'update' || c.status === 'available' ? target(c) : ''],
      ['Size', size(c.size)], ['Source', s ? s.label || s.id : c.from || c.source || ''], ['Id', c.installAs || c.id]];
    var dl = el('div', 'list facts');
    facts.filter(function (f) { return f[1]; }).forEach(function (f) {
      dl.appendChild(add(el('div', 'row bare'), el('span', 'txt t', f[0]), el('span', 'val', f[1])));
    });
    add(slot, el('h2', null, 'Details'), dl);
  }
};

/* Settings: a row that opens a page. */
function navRow(icon, label, value, to) {
  var row = el('div', 'row link');
  row.onclick = function () { go(to); };
  add(row, add(el('span', 'glyph'), svg(icon)), add(el('span', 'txt'), el('span', 't', label)), value ? el('span', 'val', value) : null, svg('next', 'chev'));
  return row;
}
function wifiOf() { var u = st && st.uplink; return u && u.wifi && typeof u.wifi === 'object' ? u.wifi : null; }
pages.settings = {
  title: 'Settings',
  build: function (root) {
    root.appendChild(header('Settings', false));
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    var u = st.uplink;
    var w = wifiOf();
    var px = st.proxy;
    if (!changed('settings', [(st.sources || []).length, (st.tokens || []).length, u ? [u.device, u.state, u.dns, w && w.link, w && w.ssid] : null,
      px || null, st.stats || null, st.updater || null, asked.stats || null])) { return; }
    var slot = root.children[1];
    slot.textContent = '';
    add(slot, el('h2', null, 'Where apps come from'), list([
      navRow('source', 'Sources', String((st.sources || []).length), 'sources'),
      navRow('account', 'GitHub accounts', String((st.tokens || []).length), 'accounts')]));
    var net = [];
    if (w) { net.push(navRow('wifi', 'Wi-Fi', wifiState(w)[0], 'wifi')); }
    if (u) { net.push(navRow('route', 'Connection', u.device ? groupOf(u.device.kind) : 'Offline', 'connection')); }
    if (u && u.dns) { net.push(navRow('globe', 'DNS', dnsLabel(u.dns), 'dns')); }
    if (px) { net.push(navRow('proxy', 'Proxy', px.on ? px.kind || 'On' : 'Off', 'proxy')); }
    if (net.length) { add(slot, el('h2', null, 'Internet'), list(net)); }
    if (st.stats && typeof st.stats.on === 'boolean') {
      add(slot, el('h2', null, 'Privacy'), list([switchRow('stats', 'stats', 'Share anonymous usage statistics', '', st.stats.on,
        function (on) { return { op: 'stats', on: on }; })]));
    }
    add(slot, el('h2', null, 'Troubleshooting'), list([navRow('installed', 'App slots', '', 'homes'), navRow('logs', 'Logs', '', 'logs')]));
    slot.appendChild(el('p', 'foot', 'Updater ' + ((st.updater && st.updater.version) || '?')));
  }
};

/* ---- sources and accounts ---- */

function channelLabel(c) {
  if (c === 'releases') { return 'Releases'; }
  if (c === 'tags') { return 'Tags'; }
  if (c === 'branch') { return 'Default branch'; }
  return /^branch:/.test(c) ? 'Branch ' + c.slice(7) : c;
}
function tokenName(t) { return t.label || t.login || t.id; }
function sourceRow(s) {
  var row = el('div', 'row');
  var sub = [s.name, s.channel ? channelLabel(s.channel) : '', SOURCE_STATE[s.status] || s.status,
    s.components !== undefined && s.components !== null ? plural(s.components, 'component') : ''].filter(Boolean).join(' · ');
  add(row, add(el('span', 'glyph'), svg(s.usb || s.type === 'usb' ? 'usb' : s.type === 'https' ? 'globe' : 'source')),
    add(el('span', 'txt'), el('span', 't', s.label || s.id), el('span', 's' + (s.status === 'error' || s.status === 'auth-needed' ? ' amber' : ''), sub),
      s.error ? el('span', 's red', s.error) : null));
  if (!s.builtin && !s.usb) {
    row.className = 'row link';
    row.onclick = function () { go('source', s.id); };
    row.appendChild(svg('next', 'chev'));
  }
  return row;
}

/* What is typed in Add source, as the Store's store_view.js parseSource takes it:
 * { type: 'github', repo, channel? }, { type: 'https', url }, or null. */
var REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
var BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._\/-]{0,199}$/;
var HTTPS = /^https:\/\/[^\/\s]+\/\S*$/;
var BARE_HOST = /^[^\/\s:.]+(?:\.[^\/\s:.]+)+(?::\d+)?\//;
var GITHUB_HOST = /^(?:https?:\/\/)?(?:www\.)?github\.com(?:\/|$)/i;
var GITHUB_REPO = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^\/\s]+\/[^\/\s]+?)(?:\.git)?(?:\/tree\/(\S+?))?\/?$/i;
function branchName(text) {
  var b;
  try { b = decodeURIComponent(String(text || '')).trim(); } catch (e) { return null; }
  return BRANCH.test(b) && b.indexOf('..') < 0 && !/\/$|\.lock$/.test(b) ? b : null;
}
function parseSource(text) {
  var t = String(text || '').trim();
  var gh = GITHUB_REPO.exec(t);
  if (gh) {
    var branch = gh[2] === undefined ? '' : branchName(gh[2]);
    if (!REPO.test(gh[1]) || branch === null) { return null; }
    return branch ? { type: 'github', repo: gh[1], channel: 'branch:' + branch } : { type: 'github', repo: gh[1] };
  }
  if (GITHUB_HOST.test(t)) { return null; }
  var repo = t.replace(/\/$/, '').replace(/\.git$/i, '');
  if (REPO.test(repo)) { return { type: 'github', repo: repo }; }
  var u = BARE_HOST.test(t) ? 'https://' + t : t.replace(/^https:\/\//i, 'https://');
  return HTTPS.test(u) && u.length <= 2048 ? { type: 'https', url: u } : null;
}
/* What a repository can be added on (the updater's source-probe answer): [[channel, label]]. */
function pickOptions(p) {
  if (!p || p.status !== 'ok') { return []; }
  var out = [];
  if (p.releases) { out.push(['releases', 'Releases']); }
  if (p.tags) { out.push(['tags', 'Tags']); }
  (p.branches || []).forEach(function (b) {
    if (branchName(b) === b) { out.push(['branch:' + b, b === p.defaultBranch ? b + ' (default branch)' : b]); }
  });
  return out;
}
var PROBE_NOTE = { 'auth-needed': 'Not found or private', offline: 'Offline', 'rate-limited': 'GitHub limit reached. Try later or sign in.' };

/* The repository being added: asked about on leaving the box or on Add; Add
 * adds it on the one thing it has, or lists what it has to pick from. */
var adding = { repo: null, seq: 0, probe: null, asking: false, wanted: false, tokens: '' };
function addNote(text) {
  $('addNote').textContent = text;
  $('addNote').hidden = !text;
}
function resetAdd() {
  adding = { repo: null, seq: adding.seq + 1, probe: null, asking: false, wanted: false, tokens: adding.tokens };
  $('pick').hidden = true;
  $('pickAuth').hidden = true;
  $('addSubmit').disabled = false;
  addNote('');
}
function addSource(body) {
  $('addSubmit').disabled = true;
  return op(body).then(function (j) {
    if (route.name !== 'sources') { return; }
    $('addSubmit').disabled = false;
    if (j) {
      $('addValue').value = '';
      resetAdd();
    }
  });
}
function addOn(repo, channel) {
  var body = { op: 'source-add', type: 'github', repo: repo };
  if (channel) { body.channel = channel; }
  return addSource(body);
}
/* The answer for the typed repository: added, its choices listed, or why not. */
function answered(wanted) {
  var p = adding.probe;
  var opts = pickOptions(p);
  var name = p.name || adding.repo;
  $('pick').hidden = true;
  $('pickAuth').hidden = p.status !== 'auth-needed';
  if (p.status === 'ok' && opts.length > 1) {
    var box = $('pickList');
    box.textContent = '';
    opts.forEach(function (o) {
      var row = el('div', 'row link');
      row.onclick = function () { addOn(name, o[0]); };
      add(row, add(el('span', 'glyph'), svg(o[0] === 'releases' || o[0] === 'tags' ? 'installed' : 'source')),
        add(el('span', 'txt'), el('span', 't', o[1])), svg('next', 'chev'));
      box.appendChild(row);
    });
    $('pickTitle').textContent = 'Add ' + name + ' from';
    $('pick').hidden = false;
    addNote('');
    return;
  }
  if (p.status === 'ok') {
    addNote('');
    if (wanted) { addOn(name, opts.length ? opts[0][0] : null); }
    return;
  }
  addNote(PROBE_NOTE[p.status] || p.error || p.status);
}
function probeRepo(repo, wanted) {
  // a check that failed (offline, no answer, the GitHub limit) is asked again
  var kept = adding.asking || (adding.probe && (adding.probe.status === 'ok' || adding.probe.status === 'auth-needed'));
  if (repo === adding.repo && kept) {
    adding.wanted = adding.wanted || wanted;
    if (adding.probe) { answered(adding.wanted); }
    return;
  }
  resetAdd();
  adding.repo = repo;
  adding.asking = true;
  adding.wanted = wanted;
  var seq = adding.seq;
  addNote('Checking');
  $('addSubmit').disabled = true;
  api('POST', '/api/op', { op: 'source-probe', repo: repo }).then(function (p) {
    if (seq !== adding.seq) { return; }
    adding.asking = false;
    adding.probe = p;
    $('addSubmit').disabled = false;
    answered(adding.wanted);
  }, function (e) {
    if (seq !== adding.seq) { return; }
    adding.asking = false;
    adding.probe = { status: 'error', error: e.message || 'Failed' };
    $('addSubmit').disabled = false;
    answered(false);
  });
}
pages.sources = {
  title: 'Sources',
  build: function (root) {
    var form = el('form', 'addbox');
    form.id = 'addForm';
    var input = el('input', 'field');
    input.id = 'addValue';
    input.setAttribute('aria-label', 'Source');
    input.placeholder = 'owner/repo or https://…';
    ['autocapitalize', 'autocorrect', 'autocomplete'].forEach(function (a) { input.setAttribute(a, 'off'); });
    input.setAttribute('spellcheck', 'false');
    var submit = el('button', 'btn primary', 'Add');
    submit.id = 'addSubmit';
    add(form, input, submit);
    var note = el('p', 'note-line');
    note.id = 'addNote';
    note.hidden = true;
    var pick = el('div', 'pick');
    pick.id = 'pick';
    pick.hidden = true;
    var pickTitle = el('h2');
    pickTitle.id = 'pickTitle';
    var pickList = el('div', 'list');
    pickList.id = 'pickList';
    add(pick, pickTitle, pickList);
    var auth = el('div', 'acts');
    auth.id = 'pickAuth';
    auth.hidden = true;
    var signIn = button('Sign in with GitHub', function () { op({ op: 'login-start' }); }, 'btn wide primary');
    signIn.id = 'pickSignIn';
    add(auth, signIn, button('Add a token', function () {
      ask({ title: 'Add a token', input: 'Paste a token', buttons: [{ label: 'Add', run: function (v) {
        return v.trim() ? op({ op: 'token-add', token: v.trim() }) : false;
      } }] });
    }, 'btn wide quiet'));
    add(root, form, note, pick, auth, el('h2', null, 'Sources'), el('div', 'slot'));
    resetAdd();
    input.oninput = function () {
      var s = parseSource(input.value);
      if (!s || s.type !== 'github' || s.channel || s.repo !== adding.repo) { resetAdd(); }
    };
    input.onchange = function () {
      var s = parseSource(input.value);
      if (s && s.type === 'github' && !s.channel) { probeRepo(s.repo, false); }
    };
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      var s = parseSource(v);
      if (!s) {
        addNote('Not owner/repo or https://host/path');
        return;
      }
      if (s.type === 'https') {
        addSource({ op: 'source-add', type: 'https', url: s.url });
      } else if (s.channel) {
        addOn(s.repo, s.channel);
      } else {
        probeRepo(s.repo, true);
      }
    };
  },
  // an answer that comes after leaving is dropped
  leave: function () { adding.seq++; },
  update: function (root) {
    $('pickSignIn').hidden = !st.signin;
    if (!changed('sources', st.sources || [])) { return; }
    var slot = root.lastChild;
    slot.textContent = '';
    slot.appendChild(list((st.sources || []).map(sourceRow), 'No sources'));
  }
};

/* The source being edited: probe is what the repository repo can be read on
 * (asked for repo), picked whether its channel was chosen here, wanted
 * whether Save waits for the answer. */
var editing = { seq: 0 };
function editNote(text) {
  $('srcNote').textContent = text;
  $('srcNote').hidden = !text;
}
function editChannels(opts, value) {
  var box = $('srcChannel');
  box.textContent = '';
  opts.forEach(function (o) {
    var opt = el('option', null, o[1]);
    opt.value = o[0];
    box.appendChild(opt);
  });
  box.value = value || '';
  $('srcChannelRow').hidden = !opts.length;
}
/* Asks what the typed repository has; its channels then, the saved one first for the saved repository. */
function editProbe(repo, wanted) {
  editing.seq++;
  editing.repo = repo;
  editing.probe = null;
  editing.picked = false;
  editing.wanted = wanted;
  var seq = editing.seq;
  var own = repo === editing.source.label ? editing.source.channel : null;
  editChannels(own ? [[own, channelLabel(own)]] : [], own);
  editNote('Checking');
  api('POST', '/api/op', { op: 'source-probe', repo: repo, id: editing.source.id }).catch(function (e) {
    return { status: 'error', error: e.message || 'Failed' };
  }).then(function (p) {
    if (seq !== editing.seq) { return; }
    editing.probe = p;
    editNote(p.status === 'ok' ? '' : PROBE_NOTE[p.status] || p.error || p.status);
    if (p.status === 'ok') {
      var opts = pickOptions(p);
      var has = opts.some(function (o) { return o[0] === editing.source.channel; });
      if (own && !has) { opts.unshift([own, channelLabel(own)]); }
      // another repository keeps the channel where it has it, else its channel is chosen here
      var sure = own || has || opts.length < 2;
      editChannels(sure ? opts : [['', 'Choose a channel']].concat(opts), own || (has ? editing.source.channel : opts.length && sure ? opts[0][0] : ''));
      if (editing.wanted && sure) { editSave(); }
    }
    editing.wanted = false;
  });
}
function editSave() {
  var s = parseSource($('srcAddress').value);
  if (!s) {
    editNote('Not owner/repo or https://host/path');
    return;
  }
  var was = editing.source;
  var body = { op: 'source-edit', id: was.id, name: $('srcName').value.trim() };
  if (s.type !== was.type) {
    // refused by the updater, which says why
    Object.keys(s).forEach(function (k) { body[k] = s[k]; });
  } else if (s.type === 'https') {
    if (s.url !== was.label) { body.type = 'https'; body.url = s.url; }
  } else if (s.channel || s.repo !== was.label || editing.picked) {
    if (!s.channel && (s.repo !== editing.repo || !editing.probe || editing.probe.status !== 'ok')) {
      if (s.repo === editing.repo && !editing.probe) { editing.wanted = true; } else { editProbe(s.repo, true); }
      return;
    }
    body.type = 'github';
    body.repo = (!s.channel && editing.probe.name) || s.repo;
    var channel = s.channel || $('srcChannel').value;
    if (!channel && $('srcChannel').children.length) {
      editNote('Choose a channel');
      return;
    }
    if (channel) { body.channel = channel; }
  }
  $('srcSave').disabled = true;
  op(body).then(function (j) {
    if (route.name !== 'source' || route.id !== was.id) { return; }
    $('srcSave').disabled = false;
    if (j) { $('back').onclick(); }
  });
}
function labelled(label, control) {
  return add(el('label', 'labelled'), el('span', 's', label), control);
}
pages.source = {
  title: 'Edit source',
  build: function (root) {
    editing = { seq: editing.seq + 1, source: null };
    var form = el('form');
    form.id = 'srcForm';
    form.hidden = true;
    var name = el('input', 'field');
    name.id = 'srcName';
    name.maxLength = 64;
    var address = el('input', 'field');
    address.id = 'srcAddress';
    [name, address].forEach(function (i) { i.setAttribute('autocomplete', 'off'); });
    ['autocapitalize', 'autocorrect'].forEach(function (a) { address.setAttribute(a, 'off'); });
    address.setAttribute('spellcheck', 'false');
    var channel = el('select', 'field');
    channel.id = 'srcChannel';
    channel.onchange = function () {
      editing.picked = true;
      editNote('');
    };
    var channelRow = labelled('Channel', channel);
    channelRow.id = 'srcChannelRow';
    channelRow.hidden = true;
    var note = el('p', 'note-line');
    note.id = 'srcNote';
    note.hidden = true;
    var save = el('button', 'btn wide primary', 'Save');
    save.id = 'srcSave';
    add(form, labelled('Name', name), labelled('Address', address), channelRow, note,
      add(el('div', 'acts'), save, button('Remove', function () {
        var s = editing.source;
        ask({ title: 'Remove source?', text: s.name ? s.label + '\n' + s.name : s.label, buttons: [{ label: 'Remove', cls: 'danger',
          run: function () { return op({ op: 'source-remove', id: s.id }).then(function (j) {
            if (j) { $('back').onclick(); }
            return j;
          }); } }] });
      }, 'btn wide quiet')));
    root.appendChild(form);
    address.oninput = function () {
      var s = parseSource(address.value);
      if (s && s.type === 'github' && !s.channel && s.repo === editing.repo) { return; }
      editing.seq++;
      editing.repo = null;
      editChannels([]);
      editNote('');
    };
    address.onchange = function () {
      var s = parseSource(address.value);
      if (s && s.type === 'github' && editing.source.type === 'github' && !s.channel && s.repo !== editing.repo) { editProbe(s.repo, false); }
    };
    form.onsubmit = function (ev) {
      ev.preventDefault();
      editSave();
    };
  },
  leave: function () { editing.seq++; },
  // filled once: what is typed stays while the state changes
  update: function () {
    if (editing.source) { return; }
    var s = (st.sources || []).filter(function (x) { return x.id === route.id && !x.builtin && !x.usb; })[0];
    if (!s) { return; }
    editing.source = s;
    $('srcName').value = s.name || '';
    $('srcAddress').value = s.label;
    $('srcForm').hidden = false;
    if (s.type === 'github') { editProbe(s.label, false); }
  }
};
pages.accounts = {
  title: 'GitHub accounts',
  build: function (root) {
    var form = el('form', 'addbox');
    var input = el('input', 'field');
    input.id = 'tokenValue';
    input.type = 'password';
    input.placeholder = 'Paste a token';
    input.setAttribute('aria-label', 'Token');
    input.setAttribute('autocomplete', 'off');
    add(form, input, el('button', 'btn primary', 'Add'));
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      op({ op: 'token-add', token: v }).then(function (j) { if (j) { input.value = ''; } });
    };
    var signIn = button('Sign in with GitHub', function () { op({ op: 'login-start' }); }, 'btn wide quiet');
    signIn.id = 'loginStart';
    add(root, form, signIn, el('h2', null, 'Accounts'), el('div', 'slot'));
  },
  update: function (root) {
    $('loginStart').hidden = !st.signin || !!st.login;
    if (!changed('accounts', [st.tokens || [], st.sources || []])) { return; }
    var sources = st.sources || [];
    var slot = root.lastChild;
    slot.textContent = '';
    slot.appendChild(list((st.tokens || []).map(function (t) {
      var used = (t.usedBy || []).map(function (id) {
        var s = sources.filter(function (x) { return x.id === id; })[0];
        return s ? (s.label || s.id) : id;
      });
      var row = el('div', 'row');
      add(row, add(el('span', 'glyph'), svg('account')), add(el('span', 'txt'), el('span', 't', tokenName(t)),
        el('span', 's', used.length ? 'Reads ' + used.join(', ') : 'Not used yet'), t.rejected ? el('span', 's red', 'Rejected by GitHub') : null),
        button('Remove', function () {
          ask({ title: 'Remove account?', text: tokenName(t), buttons: [{ label: 'Remove', cls: 'danger',
            run: function () { return op({ op: 'token-remove', id: t.id }); } }] });
        }, 'pill quiet'));
      return row;
    }), 'No accounts'));
  }
};

/* ---- Wi-Fi and the connection (as the Store's store_ui.js) ---- */

var PROJECTION = { carplay: 'CarPlay', 'android-auto': 'Android Auto' };
var GROUPS = [['', 'Automatic', [], 'route'], ['wifi', 'Wi-Fi', ['wifi'], 'wifi'], ['usb', 'USB', ['usb', 'usbecm'], 'usb'], ['phone', 'Phone', ['rndis', 'ncm', 'iphone'], 'phone']];
function groupOf(kind) {
  var g = GROUPS.filter(function (x) { return x[2].indexOf(kind) >= 0; })[0];
  return g ? g[1] : kind;
}
function wifiState(w) {
  var at = w.ssid ? ' · ' + w.ssid : '';
  if (w.link === 'unavailable') { return ['Unavailable', '']; }
  if (w.link === 'failed') { return ['Failed', 'amber']; }
  if (w.error && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) { return ['Error', 'amber']; }
  return { online: ['Online' + at, 'green'], connected: ['Connected' + at, 'blue'], connecting: ['Connecting' + at, 'blue'], off: ['Not used', ''] }[w.link] ||
    ['Not connected', ''];
}
function joinedLink(w) { return ['online', 'connected'].indexOf(w.link) >= 0; }
function bandOf(w) {
  var f = w.freq;
  if (!joinedLink(w) || typeof f !== 'number') { return ''; }
  return f >= 2400 && f < 2500 ? '2.4 GHz' : f >= 4900 && f < 5900 ? '5 GHz' : '';
}
function wifiNote(w) {
  if (w.error) { return w.error; }
  var name = w.enabled && PROJECTION[w.paused];
  if (name && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) { return 'Paused for wireless ' + name; }
  if (w.fiveOnly && joinedLink(w)) {
    return /iphone/i.test(w.ssid || '') ? 'On the iPhone, turn on Maximize Compatibility' : 'This network is 5 GHz only: CarPlay audio may drop';
  }
  return '';
}
function bars(dbm) { return typeof dbm !== 'number' ? 0 : dbm >= -60 ? 3 : dbm >= -72 ? 2 : 1; }
function wifiNets(w) {
  if (!w.enabled) { return []; }
  var scan = (Array.isArray(w.networks) ? w.networks : []).filter(function (n) { return n && n.ssid; });
  var away = (Array.isArray(w.saved) ? w.saved : []).filter(function (s) {
    return !scan.some(function (n) { return n.ssid === s; });
  }).map(function (ssid) { return { ssid: ssid, saved: true, away: true }; });
  return scan.filter(function (n) { return n.current; }).concat(scan.filter(function (n) { return !n.current; }), away);
}
function join(n) {
  if (n.saved || !n.secure) {
    op({ op: 'wifi-connect', ssid: n.ssid });
    return;
  }
  ask({ title: n.ssid, input: 'Password', buttons: [{ label: 'Join', run: function (psk) {
    if (!/^[\x20-\x7e]{8,63}$/.test(psk)) {
      showError('A Wi-Fi password is 8 to 63 letters, digits and symbols');
      return false;
    }
    return op({ op: 'wifi-connect', ssid: n.ssid, psk: psk });
  } }] });
}
function signal(n) {
  var s = el('span', 'bars b' + bars(n.signal));
  for (var i = 0; i < 3; i++) { s.appendChild(el('span')); }
  return s;
}
function netRow(w, n) {
  var joined = n.current && joinedLink(w);
  var status = n.away ? 'Saved, not in range' : n.current ? { online: 'Online', connected: 'Connected', connecting: 'Connecting' }[w.link] || 'Saved'
    : n.saved ? 'Saved' : n.secure ? 'Secured' : 'Open';
  var row = el('div', 'row' + (!n.away && !joined ? ' link' : ''));
  if (!n.away && !joined) { row.onclick = function () { join(n); }; }
  add(row, n.away ? add(el('span', 'glyph'), svg('wifi')) : signal(n),
    add(el('span', 'txt'), el('span', 't', n.ssid), el('span', 's' + (n.current ? ' green' : ''), [status, joined && bandOf(w)].filter(Boolean).join(' · '))),
    n.secure && !n.saved ? svg('lock', 'chev') : null);
  if (n.saved) {
    row.appendChild(button('Forget', function (ev) {
      ev.stopPropagation();
      ask({ title: 'Forget network?', text: n.ssid, buttons: [{ label: 'Forget', cls: 'danger',
        run: function () { return op({ op: 'wifi-forget', ssid: n.ssid }); } }] });
    }, 'pill quiet'));
  }
  return row;
}
pages.wifi = {
  title: 'Wi-Fi',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var w = wifiOf();
    var slot = root.firstChild;
    if (!changed('wifi', [w, asked.wifiOn || null, asked.wifi5 || null])) { return; }
    slot.textContent = '';
    if (!w) {
      slot.appendChild(el('div', 'empty', 'Wi-Fi is not available on this head unit'));
      return;
    }
    var s = wifiState(w);
    var scanning = !!(w.scanning || w.link === 'scanning');
    var card = add(el('div', 'card state'), add(el('span', 'glyph big ' + s[1]), svg('wifi')),
      add(el('div', 'txt'), el('span', 't', s[0]), el('span', 's', [w.ip && 'IP ' + w.ip, typeof w.signal === 'number' ? w.signal + ' dBm' : ''].filter(Boolean).join(' · '))));
    slot.appendChild(card);
    if (wifiNote(w)) { slot.appendChild(el('div', 'note amber', wifiNote(w))); }
    var toggles = [switchRow('wifiOn', 'wifi', 'Use Wi-Fi', '', w.enabled, function (on) { return { op: 'wifi-enable', on: on }; })];
    if (w.enabled && typeof w.allow5ghz === 'boolean') {
      toggles.push(switchRow('wifi5', 'wifi', 'Allow 5 GHz', 'May cause CarPlay issues', w.allow5ghz, function (on) { return { op: 'wifi-5ghz', on: on }; }));
    }
    slot.appendChild(list(toggles));
    if (!w.enabled) { return; }
    var head = add(el('div', 'h2row'), el('h2', null, 'Networks'));
    var scan = button(scanning ? 'Scanning' : 'Scan', function () { op({ op: 'wifi-scan' }); }, 'pill quiet' + (scanning ? ' busy' : ''));
    scan.disabled = scanning || w.link === 'unavailable' || w.link === 'failed';
    head.appendChild(scan);
    add(slot, head, list(wifiNets(w).map(function (n) { return netRow(w, n); }), scanning ? 'Scanning' : 'No networks found'));
  }
};
pages.connection = {
  title: 'Connection',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var u = st.uplink;
    var slot = root.firstChild;
    if (!changed('connection', [u || null, asked.prefer || null, asked.usbPhone || null])) { return; }
    slot.textContent = '';
    if (!u) {
      slot.appendChild(el('div', 'empty', 'No internet driver on this head unit'));
      return;
    }
    var using = u.device ? groupOf(u.device.kind) : '';
    slot.appendChild(add(el('div', 'card state'), add(el('span', 'glyph big ' + (u.state === 'online' ? 'green' : u.device ? 'blue' : '')), svg('route')),
      add(el('div', 'txt'), el('span', 't', u.device ? (u.state === 'online' ? 'Online' : 'Connecting') + ' through ' + using : 'Offline'),
        el('span', 's', u.device && u.device.name ? u.device.name : ''))));
    var preferred = shown('prefer', u.preferred || '');
    add(slot, el('h2', null, 'Try first'), list(GROUPS.map(function (g) {
      var row = el('div', 'row link');
      row.onclick = function () { send('prefer', g[0], { op: 'uplink-prefer', kind: g[0] }); };
      add(row, add(el('span', 'glyph'), svg(g[3])), add(el('span', 'txt'), el('span', 't', g[1]), g[1] === using ? el('span', 's green', 'In use') : null),
        g[0] === preferred ? svg('check', 'chev on') : null);
      return row;
    })));
    if (typeof u.usbPhone === 'boolean') {
      slot.appendChild(list([switchRow('usbPhone', 'usb', 'Phone over USB', '', u.usbPhone, function (on) { return { op: 'usb-phone', on: on }; })]));
    }
  }
};
function dnsLabel(server) {
  return { network: 'Network (recommended)', google: 'Google', cloudflare: 'Cloudflare', quad9: 'Quad9' }[server] || server;
}
pages.dns = {
  title: 'DNS',
  build: function (root) {
    var form = el('form', 'addbox');
    var input = el('input', 'field');
    input.id = 'dnsValue';
    input.placeholder = 'IPv4';
    input.setAttribute('aria-label', 'Custom DNS address');
    input.setAttribute('maxlength', '15');
    input.setAttribute('inputmode', 'decimal');
    add(form, input, el('button', 'btn primary', 'Save'));
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) { showError('Enter a valid IPv4 address'); return; }
      op({ op: 'dns-set', server: v }).then(function (j) { if (j) { input.value = ''; } });
    };
    add(root, el('div', 'slot'), el('h2', null, 'Custom'), form);
  },
  update: function (root) {
    var current = st.uplink && st.uplink.dns;
    if (!changed('dns', [current, st.dnsTest])) { return; }
    var slot = root.firstChild;
    slot.textContent = '';
    var busy = st.dnsTest === 'checking';
    root.children[1].hidden = root.children[2].hidden = !current;
    root.children[2].lastChild.disabled = busy;
    if (!current) { slot.appendChild(el('div', 'empty', 'DNS settings unavailable')); return; }
    var choices = ['network', 'google', 'cloudflare', 'quad9'];
    if (choices.indexOf(current) < 0) { choices.push(current); }
    var rows = choices.map(function (server) {
      var row = button('', function () { op({ op: 'dns-set', server: server }); }, 'row link');
      row.disabled = busy;
      row.setAttribute('aria-pressed', String(current === server));
      return add(row, add(el('span', 'glyph'), svg('globe')), add(el('span', 'txt'), el('span', 't', dnsLabel(server))),
        server === current ? svg('check', 'chev on') : null);
    });
    var test = button(busy ? 'Checking…' : 'Test connection', function () { op({ op: 'dns-test' }); }, 'pill');
    test.disabled = busy;
    add(slot, list(rows), add(el('div', 'card state'), add(el('div', 'txt'),
      el('span', 't', 'GitHub'), st.dnsTest === 'connected' ? el('span', 's green', 'Connected') : null), test));
  }
};
pages.proxy = {
  title: 'Proxy',
  build: function (root) {
    var form = el('form', 'addbox');
    var input = el('input', 'field');
    input.id = 'proxyValue';
    input.placeholder = 'socks5://192.168.8.1:7891';
    input.setAttribute('aria-label', 'Proxy');
    ['autocapitalize', 'autocorrect', 'autocomplete'].forEach(function (a) { input.setAttribute(a, 'off'); });
    input.setAttribute('spellcheck', 'false');
    add(form, input, el('button', 'btn primary', 'Save'));
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      op({ op: 'proxy-set', url: v }).then(function (j) { if (j) { input.value = ''; } });
    };
    add(root, el('div', 'slot'), form);
  },
  update: function (root) {
    var px = st.proxy || { on: false };
    if (!changed('proxy', px)) { return; }
    var slot = root.firstChild;
    slot.textContent = '';
    var row = add(el('div', 'card state'), add(el('span', 'glyph big ' + (px.error ? 'amber' : px.on ? 'green' : '')), svg('proxy')),
      add(el('div', 'txt'), el('span', 't', px.on ? (px.kind || 'Proxy') + (px.address ? ' ' + px.address : '') : 'Off'), px.error ? el('span', 's amber', px.error) : null));
    if (px.on) { row.appendChild(button('Turn off', function () { op({ op: 'proxy-set', url: '' }); }, 'pill quiet')); }
    slot.appendChild(row);
  }
};

pages.homes = {
  title: 'App slots',
  build: function (root) {
    function refresh() {
      root.textContent = '';
      var note = el('p', 'foot', 'Checking app slots…');
      add(root, note);
      return op({ op: 'home-list' }).then(function (j) {
        if (!j) { note.textContent = 'App slots unavailable.'; return; }
        note.textContent = j.pending || j.result || '';
        note.hidden = !note.textContent;
        if (j.pending) {
          if (j.key) {
            add(root, button('Cancel recovery', function () {
              op({ op: 'home-cancel', key: j.key }).then(refresh);
            }, 'btn wide quiet'));
          }
          return;
        }
        var rows = (j.held || []).map(function (h) {
          var check = button('Preview', function () {
            check.disabled = true;
            op({ op: 'home-preview', uid: String(h.uid) }).then(function (r) {
              check.disabled = false;
              if (!r || !r.preview || page !== pages.homes) { return; }
              ask({ title: 'Recover at next restart?', text: r.preview, buttons: [
                { label: 'Schedule recovery', run: function () {
                  return op({ op: 'home-queue', uid: String(h.uid), key: r.key }).then(function (a) {
                    if (a) { refresh(); return true; }
                  });
                } }
              ] });
            });
          }, 'pill');
          return add(el('div', 'row'), add(el('span', 'txt'), el('span', 't', h.name), el('span', 's', 'UID ' + h.uid)), check);
        });
        add(root, el('h2', null, 'Homes without a registration'), list(rows, j.available ? 'No unregistered BMW app homes found.' : 'App inventory unavailable.'));
      });
    }
    refresh();
  },
  update: function () {}
};

/* ---- logs ---- */

function logName(src) { return src === 'updater' ? 'mgu-updater.log' : src + '.log'; }
function save(name, text) { saveBlob(name, new Blob([text], { type: 'text/plain' })); }
function saveBlob(name, blob) {
  var a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
}
function copy(text) {
  var t = el('textarea', 'offscreen');
  t.value = text;
  t.setAttribute('readonly', '');
  document.body.appendChild(t);
  t.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { /* none */ }
  document.body.removeChild(t);
  showError(ok ? '' : 'Copy failed: use Download');
}
/* A log archive the Store saved on the car. */
function saveArchive(name) {
  showError('');
  fetch('/api/saved?name=' + encodeURIComponent(name), { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
    .then(function (r) {
      if (r.status === 401) { locked(); throw new Error(''); }
      if (!r.ok) { return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || ('HTTP ' + r.status)); }); }
      return r.blob();
    })
    .then(function (b) { saveBlob(name, b); }, function (e) { showError(e.message); });
}
function archiveRow(l) {
  var row = el('div', 'row link');
  row.onclick = function () { saveArchive(l.name); };
  add(row, add(el('span', 'glyph'), svg('logs')), add(el('span', 'txt'), el('span', 't', l.name)), el('span', 'val', size(l.size)));
  return row;
}
var logShown = { src: null, text: '' };
pages.logs = {
  title: 'Logs',
  build: function (root) {
    var all = button('Download all logs', function () {
      all.disabled = true;
      var srcs = [];
      var opts = $('logSrc').options;
      for (var i = 0; i < opts.length; i++) { srcs.push(opts[i].value); }
      var parts = ['==== state ====\n' + JSON.stringify(st, null, 1)];
      srcs.reduce(function (p, src) {
        return p.then(function () {
          return api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) { return j.text || ''; }, function (e) { return e.message; })
            .then(function (text) { parts.push('==== ' + logName(src) + ' ====\n' + text); });
        });
      }, Promise.resolve()).then(function () {
        all.disabled = false;
        var d = new Date();
        var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
        save('mgu-logs-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.txt', parts.join('\n\n'));
      });
    }, 'btn wide primary');
    all.id = 'logAll';
    var pick = $('logPick');
    pick.hidden = false;
    var pre = el('pre', 'log');
    pre.hidden = true;
    var tools = add(el('div', 'acts row2'), button('Copy', function () { copy(logShown.text); }, 'btn quiet'),
      button('Download', function () { save(logName(logShown.src), logShown.text); }, 'btn quiet'));
    tools.hidden = true;
    $('logForm').onsubmit = function (ev) {
      ev.preventDefault();
      var src = $('logSrc').value;
      pre.hidden = false;
      pre.textContent = '…';
      tools.hidden = true;
      api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) {
        logShown = { src: src, text: j.text || '' };
        pre.textContent = logShown.text || '(empty)';
        pre.scrollTop = pre.scrollHeight;
        tools.hidden = !logShown.text;
      }, function (e) { pre.textContent = e.message; });
    };
    var saved = el('div');
    saved.id = 'logSaved';
    add(root, all, saved, el('h2', null, 'One log'), pick, tools, pre);
  },
  update: function () {
    var saved = Array.isArray(st.savedLogs) ? st.savedLogs : [];
    if (!changed('logs', saved)) { return; }
    var box = $('logSaved');
    box.textContent = '';
    if (saved.length) { add(box, el('h2', null, 'Saved on the car'), list(saved.map(archiveRow))); }
  },
  leave: function () { var p = $('logPick'); p.hidden = true; document.body.appendChild(p); }
};

/* ---- navigation: tabs, pages pushed on them, the phone's Back ---- */

var TABS = ['store', 'installed', 'settings'];
var PARENT = { sources: 'settings', source: 'sources', accounts: 'settings', wifi: 'settings', connection: 'settings', dns: 'settings', proxy: 'settings', homes: 'settings', logs: 'settings' };
var pushed = 0;
function hashOf(r) { return '#/' + r.name + (r.id ? '/' + encodeURIComponent(r.id) : ''); }
function fromHash() {
  var h = /^#\/([a-z]+)(?:\/(.+))?$/.exec(location.hash);
  if (!h || !pages[h[1]]) { return { name: 'store', id: null }; }
  try { return { name: h[1], id: h[2] ? decodeURIComponent(h[2]) : null, from: null }; } catch (e) { return { name: 'store', id: null }; }
}
function show(r) {
  if (page && page.leave) { page.leave(); }
  route = r;
  page = pages[r.name];
  last[r.name] = null;
  var view = $('view');
  view.textContent = '';
  var root = el('div', 'page');
  view.appendChild(root);
  var sub = TABS.indexOf(r.name) < 0;
  $('bar').hidden = !sub;
  $('barTitle').textContent = page.title;
  var tab = r.name === 'app' ? r.from || 'store' : r.name;
  while (PARENT[tab]) { tab = PARENT[tab]; }
  TABS.forEach(function (t) { $('tab-' + t).className = 'tab' + (t === tab ? ' on' : ''); });
  page.build(root);
  window.scrollTo(0, 0);
  if (st) { update(); }
}
function go(name, id) {
  var r = { name: name, id: id || null, from: name === 'app' ? (TABS.indexOf(route.name) >= 0 ? route.name : route.from) : null };
  if (TABS.indexOf(name) >= 0) {
    pushed = 0;
    history.replaceState(r, '', hashOf(r));
  } else {
    pushed++;
    history.pushState(r, '', hashOf(r));
  }
  show(r);
}
window.addEventListener('popstate', function (ev) {
  pushed = Math.max(0, pushed - 1);
  closeSheet();
  show(ev.state && pages[ev.state.name] ? ev.state : fromHash());
});
// a code scanned again in a tab showing the page changes only the fragment
window.addEventListener('hashchange', function () {
  if (/^#t=[0-9a-f]+$/.test(location.hash)) { location.reload(); }
});
$('back').onclick = function () {
  if (pushed > 0) {
    history.back();
  } else {
    go(route.name === 'app' ? route.from || 'store' : PARENT[route.name] || 'store');
  }
};
TABS.forEach(function (t) { $('tab-' + t).onclick = function () { go(t); }; });

/* ---- what shows above every page ---- */

function renderTop(s) {
  var b = s.busy;
  var banner = $('busy');
  // its own page shows the progress itself
  banner.hidden = !b || (route.name === 'app' && route.id === b.id);
  if (b) {
    var c = find(b.id);
    $('busyText').textContent = (PHASE[b.phase] || b.phase) + ' ' + (c ? titleOf(c) : b.id);
    $('busyNum').textContent = b.phase === 'download' && b.total ? percent(b) + '%' : '';
    $('busyFill').style.width = (b.phase === 'download' && b.total ? percent(b) : 100) + '%';
    banner.onclick = function () { go('app', b.id); };
  }
  $('safe').hidden = !s.safeMode;
  $('safeOff').hidden = !!s.busy;
  $('stateErr').textContent = s.rebootError || '';
  $('stateErr').hidden = !s.rebootError;
  var l = s.login;
  $('login').hidden = !l;
  if (l) {
    $('loginCode').textContent = l.code || '';
    var a = $('loginUrl');
    var href = /^https:\/\//.test(l.url || '') ? l.url : '';
    a.textContent = href.replace(/^https:\/\//, '');
    if (href) { a.href = href; } else { a.removeAttribute('href'); }
    var ls = { pending: 'Waiting for GitHub', done: 'Signed in', error: 'Failed', expired: 'Expired' }[l.status] || l.status;
    $('loginStatus').textContent = ls + (l.error ? ': ' + l.error : '');
    $('loginCancel').hidden = l.status !== 'pending';
  }
  var n = updates().length;
  $('badge').textContent = n ? String(n) : '';
  $('badge').hidden = !n;
}
$('safeOff').onclick = function () { op({ op: 'safe-mode-off' }); };
$('loginCancel').onclick = function () { op({ op: 'login-cancel' }); };

function update() {
  if (!st) { return; }
  // an ask past its 10 s goes, and the page shows the state again
  Object.keys(asked).forEach(function (k) { if (Date.now() > asked[k].until) { delete asked[k]; } });
  renderTop(st);
  page.update($('view').firstChild);
  // a token added for a repository no account reached: ask again
  var toks = (st.tokens || []).map(function (t) { return t.id; }).join(',');
  if (toks !== adding.tokens) {
    var again = adding.probe && adding.probe.status === 'auth-needed' && route.name === 'sources' ? adding.repo : null;
    adding.tokens = toks;
    if (again) {
      resetAdd();
      probeRepo(again, false);
    }
  }
}
function locked() {
  try { sessionStorage.removeItem(KEY); } catch (e) { /* none */ }
  token = null;
  $('app').hidden = true;
  $('locked').hidden = false;
}
var inflight = false;
function poll() {
  if (!token || inflight) { return; }
  inflight = true;
  api('GET', '/api/state').then(function (s) {
    inflight = false;
    $('down').hidden = true;
    st = s;
    $('locked').hidden = true;
    $('app').hidden = false;
    update();
  }, function (e) {
    inflight = false;
    if (e.message) { $('down').textContent = e.message; $('down').hidden = false; $('app').hidden = false; }
  });
}

if (!token) { locked(); return; }
var start = m ? { name: 'store', id: null } : fromHash();
history.replaceState(start, '', hashOf(start));
show(start);
poll();
setInterval(poll, 2000);
})();
