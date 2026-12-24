'use strict';
const { t: tr } = require('./i18n.js');
const { gridView, listView } = require('./am_store_widgets.js');
/**
 * What the renderer screens (src/am_screens.js) show, from mgu-updater's
 * state: view(model) -> { screen, values: { element: opts } } for the page on
 * top. No I/O, so tools/test_screens.js checks every page offline. Based on
 * IterioDev's App Manager 2 view (mgu-app-store apps/oap-appmanager/
 * javascript/store_ui.js), fed from the
 * updater's components, sources, accounts, sign-in and phone page.
 *
 * model: { st (the updater's state or null), connected, secret (whether the
 * updater secret is there), version (this Store's), stack (pages; the first
 * { name: 'main' }), tab (store, installed, sources, settings), filter (all,
 * app, tool), sourceFilter (selected ids, empty for all), note (the Sources status line), login ({ waiting, refusal }),
 * webText (the web-url file), accountsNote ({ text, error }: the Accounts
 * status line), pick (the GitHub repo being added: { repo, probe (the
 * updater's answer, null while it looks), tokenNote (Add token's status
 * belongs on its page) }, or null), uplinkNote (the uplink's refusal of the
 * last Wi-Fi or preferred-connection request), actionNote (why the last Remove or Undo update failed:
 * { id, op, error, by }, on that component's page), restartNote (why the last Restart head unit was not
 * sent or was refused), logsNote (the refusal of
 * the last Save logs), held (the Installed lists'
 * rows to keep in this order: { apps, services } ids, and restart: whether
 * its Restart now shows; or null) }.
 *
 * What a press does rides on the values as `act`: on a button's opts, on
 * each nav, grid and list item, on each filter cell (acts). The acts:
 * { do: 'tab', tab }, { do: 'filter', filter }, { do: 'open', page },
 * { do: 'repository', id }, { do: 'repository-page', start },
 * { do: 'back' }, { do: 'check' }, { do: 'install', id }, { do: 'update-all' }, { do: 'cancel', id }, { do: 'cancel-all' },
 * { do: 'remove', id, tools? }, { do: 'restart' }, { do: 'safe-mode-off' },
 * { do: 'source-remove', id }, { do: 'account-remove', id }, { do: 'add-source' },
 * { do: 'add-token' }, { do: 'sign-in' }, { do: 'sign-in-cancel' }, { do: 'phone' },
 * { do: 'branch-page', start }, { do: 'find-branch' },
 * { do: 'pick', channel }, { do: 'pick-retry' }, { do: 'pick-add-token' }, { do: 'key', key } (typeKey),
 * { do: 'wifi-power' }, { do: 'wifi-5ghz' }, { do: 'wifi-scan' }, { do: 'wifi-join', ssid }, { do: 'wifi-password', ssid },
 * { do: 'wifi-forget', ssid }, { do: 'uplink-prefer', kind }, { do: 'usb-phone' }, { do: 'proxy-toggle' }, { do: 'proxy-edit' },
 * { do: 'stats-toggle' }, { do: 'logs-save' }, { do: 'code-add', source }, { do: 'code-remove', source, id }.
 *
 * Offers (state.offers: apps a source lists without a download) are tiles
 * on Store tagged Not owned (Pending while it has a status), each opening its page (offer: { source, id }):
 * Scan to buy over its buyUrl's QR code, and Enter licence code, which adds a code to its source.
 * An offer with a status shows only that status, where an app page shows its install's progress. A
 * code that unlocks it turns the page into the component's. An https
 * source's page lists its codes (state.sources[].codes), each opening its
 * Remove confirm step, and Add licence code. model.codeNote: { source, text, error }, the last code's
 * progress or refusal, shown on that source's and its offers' pages.
 *
 * The type page ({ name: 'type', title, text, shift, sym, layout, symbols,
 * go, secret, max, min, label }) is text typed on the drawn keyboard: layout 'url'
 * (URLs and tokens, the default) or 'text' (words; with symbols its '#+='
 * page has every printable ASCII symbol), go the Enter key's text, secret
 * shows only the last 4 characters ('password': none), max the length (300), min the length
 * its Enter key takes, label the text box's caption.
 *
 * The Wi-Fi page (wifi) and the preferred connection (prefer) show the
 * uplink's state (state.uplink: mgu-uplink 0.7.0's status.json through the
 * updater) and are there only with its Wi-Fi.
 *
 * The proxy (state.proxy: { on, kind, address, error }, an updater from
 * 0.8.27) is a row in Network options and its page (proxy): on or off, and its
 * address; model.proxyNote is the refusal of the last change.
 *
 * Usage statistics (state.stats: { on }, an updater that sends them) are
 * a row in Settings and its page (stats): the switch and what is sent.
 */
const { PHASE, percent, rowAction, capacityWarning, statusLine, repositories, sourceLabel, sourceState, sourceActions, sourceChannel, sourceAccount,
    tokenLabel, tokenState, tokenSources, accountsState, loginStatus, loginCode, phoneState, phoneAddress, hmiNames,
    notForUnit, removable, requiredAlone, undoable, setupable, pickOptions, probeStatus, actionRefusal, sourceNames, listed, startPending,
    offersOf, offerFor, componentFor, codeLabel, codeState } = require('./store_view.js');

const GREEN = '#35d07f';
const BLUE = '#3d9bff';
const AMBER = '#ffb020';
const RED = '#ff5a5f';
const TEAL = '#36e0c0';
const DIM = 'dim';
const PALETTE = [['#2d7fd6', '#16588e'], ['#ff4b55', '#a8101c'], ['#ffc24d', '#c77700'], ['#5fb4ff', '#1f5fd0'],
    ['#b48cff', '#6a3fd0'], ['#36e0c0', '#118c78'], ['#5be38e', '#1f9a52'], ['#ff8a4c', '#c4501a']];
const TABS = ['store', 'installed', 'sources', 'settings'];
const FILTERS = ['all', 'app', 'tool'];

const size = (b) => (!b ? '' : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
function colors(id) {           // a steady colour per component for its letter tile
    let h = 0;
    for (const ch of String(id)) {
        h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    }
    return PALETTE[h % PALETTE.length].join(',');
}
const plural = (n, word) => tr(`{0} ${word}${n === 1 ? '' : 's'}`, n);
const isTool = (c) => c.kind !== 'app';
/* The version a row would install: a branch's new commit, else its version. */
const target = (c) => (c.revision && c.version === c.installed ? c.revision : c.version);

const rawComps = (m) => (m.connected && m.st && Array.isArray(m.st.components) ? m.st.components : []);
/* The components the Store lists (store_view.js listed). */
function comps(m) {
    return rawComps(m).filter(listed);
}
/* Its title, with its source's name where another listed row has the same title (two sources' DOOM). */
function named(m, c) {
    const name = sourceNames(comps(m), sources(m))(c);
    return name && comps(m).some((o) => o !== c && o.title === c.title) ? `${c.title} (${name})` : c.title;
}
/* A component's page: its row, else (its row's id changed with an install)
 * the row of the same source and listed id, else (its source turned to a
 * stick copying it, or back) the row of its id. */
const pageOf = (c) => ({ name: 'app', id: c.id, source: c.source, listed: c.listedId || c.id });
function rowOf(m, page) {
    // a stick that copies a source offers its rows in turn with it
    const usb = (id) => (sources(m) || []).some((s) => s.id === id && s.usb);
    // a component removed on its page stays there, though no longer listed
    const all = comps(m).concat(rawComps(m).filter((c) => !listed(c)));
    return all.find((c) => c.id === page.id && (!page.source || c.source === page.source)) ||
        all.find((c) => page.source && c.source === page.source && (c.listedId || c.id) === page.listed) ||
        all.find((c) => c.id === page.id && (usb(c.source) || usb(page.source))) || null;
}
function sources(m) {
    return m.connected && m.st && Array.isArray(m.st.sources) ? m.st.sources : null;
}
/* The offers the Store lists (store_view.js offersOf). */
function offers(m) {
    return m.connected && m.st ? offersOf(m.st) : [];
}
/* An offer's page: its offer, else (a code unlocked it) null. */
function offerOf(m, page) {
    return offerFor(offers(m), page);
}
/* The component in an offer page's place (store_view.js componentFor). */
function unlockedOf(m, page) {
    return componentFor(comps(m), page);
}
function tokens(m) {
    return m.connected && m.st && Array.isArray(m.st.tokens) ? m.st.tokens : null;
}
function find(list, id) {
    return (list || []).find((x) => x.id === id) || null;
}
const busyOf = (m) => (m.connected && m.st ? m.st.busy : null);

/* The Restart buttons show while the updater is there and not restarting
 * the unit (one before 0.1.4 reports no rebooting). */
function restartShown(m) {
    return !!(m.connected && m.st && m.st.rebooting === false);
}

/* They can be pressed while nothing installs, updates, is removed or waits
 * to; greyed out otherwise. */
function canRestart(m) {
    return restartShown(m) && !m.st.busy && !rawComps(m).some((c) => c.queued);
}

/* Restart now on Store and Installed while a listed component waits for a
 * restart (an installed tool, or an iDrive 8 app change queued for the next
 * start): it opens Restart head unit's confirm step. Greyed out while an
 * install runs or waits, it keeps its place in the focus order, so the rows
 * after it keep theirs (the focus is their index). keep: shown or not as
 * drawn (Installed's held rows). */
function restartNow(m, keep) {
    return restartShown(m) && (typeof keep === 'boolean' ? keep : comps(m).some((c) => c.pendingReboot))
        ? button(tr("Restart now"), { do: 'open', page: { name: 'confirm', kind: 'restart' } },
            { vicon: 'refresh', style: 'primary', color: BLUE, disabled: !canRestart(m), keepPlace: true })
        : hidden;
}

/* Leave safe mode on Store while the deploy tool's safe mode keeps our
 * tools off and nothing installs (the widget start screen's rule); Restart
 * now gives it its place meanwhile. */
function safeModeOff(m) {
    return m.connected && m.st && m.st.safeMode && !m.st.busy
        ? button(tr("Leave safe mode"), { do: 'safe-mode-off' }, { vicon: 'unlock', style: 'primary', color: BLUE })
        : hidden;
}

/* Why the last restart failed or was refused, beside Restart head unit. */
function restartFailed(m) {
    const st = m.connected ? m.st : null;
    const why = (st && st.rebootError) || m.restartNote;
    return why && !(st && st.busy) ? tr("Restart failed: {0}", why) : null;
}

/* The icon fields of a component: its picture (components[].icon, a file
 * the Store reads), else a letter tile; tools round. */
function iconOf(c) {
    return { icon: c.icon ? `key:${c.icon}` : '', vicon: '', letter: String(c.title || c.id || '?')[0], kind: isTool(c) ? 'service' : 'app',
        colors: colors(c.id), badge: '', progress: -1 };
}

/* A tile's second line, its colour, badge and progress. */
function tileState(c, busy) {
    if (busy && busy.id === c.id) {
        const p = busy.phase === 'download' ? percent(busy) : -1;
        return { sub: p >= 0 ? tr("Downloading {0} %", p) : tr(PHASE[busy.phase] || 'Installing'), subColor: BLUE, badge: '',
            progress: p >= 0 ? p / 100 : 1 };
    }
    if (c.queued) {
        return { sub: tr("Waiting"), subColor: AMBER, badge: 'queued', progress: -1 };
    }
    if (notForUnit(c)) {
        return { sub: tr("Not for this head unit"), subColor: AMBER, badge: c.installed ? 'installed' : '', progress: -1 };
    }
    if (c.blocked) {
        return c.installed ? { sub: tr("Installed"), subColor: GREEN, badge: 'installed', progress: -1 }
            : { sub: tr("Not installable"), subColor: AMBER, badge: '', progress: -1 };
    }
    if (c.error) {
        return { sub: tr("Failed"), subColor: RED, badge: '', progress: -1 };
    }
    if (startPending(c)) {
        return { sub: tr("Restart pending"), subColor: AMBER, badge: c.installed ? 'installed' : '', progress: -1 };
    }
    if (c.status === 'update') {
        return { sub: tr("Update {0}", target(c)), subColor: BLUE, badge: 'update', progress: -1 };
    }
    if (c.installed && c.repair) {
        return { sub: tr("Not working"), subColor: AMBER, badge: 'installed', progress: -1 };
    }
    if (setupable(c, busy)) {
        return { sub: tr("Needs setup"), subColor: AMBER, badge: 'installed', progress: -1 };
    }
    if (c.status === 'available') {
        return { sub: [c.version, size(c.size)].filter(Boolean).join(' · '), subColor: DIM, badge: '', progress: -1 };
    }
    if (c.pendingReboot) {
        return { sub: tr("Restart pending"), subColor: AMBER, badge: 'installed', progress: -1 };
    }
    return { sub: tr("Installed"), subColor: GREEN, badge: 'installed', progress: -1 };
}

/* Whether something runs or waits on the component, as tileState tells it:
 * its install or removal, a queued one, a failure, a restart pending, an
 * update, or its setup. */
function pending(c, busy) {
    if ((busy && busy.id === c.id) || c.queued) {
        return true;
    }
    return !notForUnit(c) && !c.blocked && !!(c.error || startPending(c) || c.status === 'update' || c.pendingReboot || setupable(c, busy));
}

/* A tile; name: its screen's sourceNames. */
function tile(m, c, busy, name) {
    return Object.assign(iconOf(c), { id: c.id, title: c.title, src: name(c), act: { do: 'open', page: pageOf(c) } }, tileState(c, busy));
}

function nav(m, sel) {
    const updates = comps(m).filter((c) => c.status === 'update' && !notForUnit(c) && !c.blocked && !startPending(c)).length;
    const usbIds = (sources(m) || []).filter((s) => s.usb).map((s) => s.id);
    const usbNew = comps(m).filter((c) => usbIds.indexOf(c.source) >= 0 && (c.status === 'available' || c.status === 'update') &&
        !notForUnit(c) && !c.blocked && !startPending(c)).length;
    return { sel, items: [[tr("Store"), 'grid', ''], [tr("Installed"), 'check', updates || ''], [tr("Sources"), 'sources', usbNew || ''], [tr("Settings"), 'gear', '']]
        .map(([label, vicon, badge], i) => ({ id: TABS[i], label, vicon, badge: String(badge), act: { do: 'tab', tab: TABS[i] } })) };
}

const hidden = { hidden: true };
const button = (text, act, extra) => Object.assign({ hidden: false, disabled: false, text, act, vicon: '' }, extra);

/* ---- the tabs ---- */

function storeView(m, page) {
    const busy = busyOf(m);
    const allComps = comps(m);
    const srcs = sources(m);
    const busyRow = busy && find(allComps, busy.id);
    // the status line names a row as the tiles tell it apart
    const allName = sourceNames(allComps, srcs);
    const titleCount = Object.create(null);
    for (let i = 0; i < allComps.length; i++) {
        const tt = allComps[i].title;
        titleCount[tt] = (titleCount[tt] || 0) + 1;
    }
    const nameOf = (c) => {
        const n = allName(c);
        return n && titleCount[c.title] > 1 ? `${c.title} (${n})` : c.title;
    };
    const st = m.st && Object.assign({}, m.st, { components: m.st.components.map((c) => (listed(c) ? Object.assign({}, c, { title: nameOf(c) }) : c)) });
    const choices = repositories(srcs);
    const selected = choices.length > 1 ? m.sourceFilter || [] : [];
    const install = m.installFilter || 'all';
    const matchesSource = (c) => (!selected.length || selected.includes(c.source)) &&
        (m.filter === 'all' || (m.filter === 'app' ? !isTool(c) : isTool(c)));
    const isUpdate = (c) => c.status === 'update' && !notForUnit(c) && !c.blocked && !startPending(c);
    const inInstall = (c) => install === 'all' || (install === 'installed' ? !!c.installed :
        install === 'not-installed' ? !c.installed : install === 'updates' ? isUpdate(c) : true);
    const beforeSort = allComps.filter((c) => matchesSource(c) && inInstall(c));
    // Sorting: By name or By date, A-Z or Z-A (for By date A-Z is newest first), all
    // repositories mixed or one group per repository in the sources' order.
    const sortDir = m.sortDir === 'za' ? 'za' : 'az';
    const sortBy = m.sortBy === 'date' ? 'date' : 'name';
    const sortScope = m.sortScope === 'repo' ? 'repo' : 'all';
    const dir = sortDir === 'za' ? -1 : 1;
    const titleCmp = (a, b) => {
        const t = String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base', numeric: true });
        if (t !== 0) return t;
        const ia = String(a.id || a.source || ''), ib = String(b.id || b.source || '');
        return ia < ib ? -1 : ia > ib ? 1 : 0;
    };
    // By date is the version's publish date (components[].updatedAt); never the install time.
    const timeOf = (c) => {
        const v = c && c.updatedAt;
        if (typeof v === 'number' && isFinite(v) && v > 0) return v;
        if (typeof v === 'string' && v && isFinite(Date.parse(v))) return Date.parse(v);
        return null;
    };
    const sortCmp = (a, b) => {
        if (sortBy === 'date') {
            const ta = timeOf(a), tb = timeOf(b);
            if (ta !== null && tb !== null && ta !== tb) return sortDir === 'az' ? tb - ta : ta - tb;
            if (ta !== null && tb === null) return -1;
            if (ta === null && tb !== null) return 1;
            return titleCmp(a, b) * dir;
        }
        return titleCmp(a, b) * dir;
    };
    const srcOrder = Object.create(null);
    (srcs || []).forEach((s, i) => { srcOrder[s.id] = i; });
    const groupOf = (c) => (c.source !== undefined && srcOrder[c.source] !== undefined ? srcOrder[c.source] : (srcs || []).length);
    const list = beforeSort.slice().sort(sortCmp);
    if (sortScope === 'repo') {
        list.sort((a, b) => groupOf(a) - groupOf(b) || sortCmp(a, b));
    }
    const name = sourceNames(list, srcs);
    const checking = !!(m.connected && m.st && m.st.catalog && m.st.catalog.checking);
    const online = m.connected && m.st && m.st.online;
    const status = busyRow ? '' : statusLine(st, m.connected, m.secret, m.restartNote);
    const shownOffers = install === 'all' ? offers(m).filter(matchesSource) : [];
    return {
        title: { text: tr("Store") },
        subtitle: busyRow ? { text: `${busy.phase === 'download' ? tr("Downloading {0} %", percent(busy)) : tr(PHASE[busy.phase] || 'Installing')} · ${nameOf(busyRow)}`, color: BLUE }
            : { text: status, color: status && status === capacityWarning(st && st.capacity) ? AMBER : DIM },
        filter: { sel: Math.max(0, FILTERS.indexOf(m.filter)), acts: FILTERS.map((f) => ({ do: 'filter', filter: f })) },
        online: { items: !m.connected ? [] : checking ? [{ text: tr("Checking"), color: BLUE, dot: true }]
            : online ? [{ text: tr("Online"), color: GREEN, dot: true }] : [{ text: tr("Offline"), color: AMBER, dot: true }] },
        safeModeOff: safeModeOff(m),
        restartNow: safeModeOff(m).hidden ? restartNow(m) : hidden,
        sort: button(tr("Sort"), page.name === 'sort' ? { do: 'back' } : { do: 'open', page: { name: 'sort' } }, { vicon: '', style: 'sort' }),
        sourceFilter: choices.length > 1 ? button(tr("Sources"), { do: 'open', page: { name: 'repositories' } },
            { count: selected.length }) : hidden,
        // The filter's install state above the repository list (opened by the funnel).
        stateFilter: page.name === 'repositories' ? { items: [tr("All"), tr("Only installed"), tr("Only not installed"), tr("Updates only")].join(','),
            sel: install === 'installed' ? 1 : install === 'not-installed' ? 2 : install === 'updates' ? 3 : 0,
            acts: [{ do: 'install-filter', value: 'all' }, { do: 'install-filter', value: 'installed' },
                { do: 'install-filter', value: 'not-installed' }, { do: 'install-filter', value: 'updates' }] } : null,
        // The sort panel opened by the sort icon.
        sortState: page.name === 'sort' ? { items: [tr("A-Z"), tr("Z-A")].join(','), sel: sortDir === 'za' ? 1 : 0,
            acts: [{ do: 'sort-dir', value: 'az' }, { do: 'sort-dir', value: 'za' }] } : null,
        sortRows: page.name === 'sort' ? [{ title: tr("By name"), checked: sortBy === 'name', act: { do: 'sort-by', value: 'name' } },
            { title: tr("By date"), checked: sortBy === 'date', act: { do: 'sort-by', value: 'date' } }] : null,
        sortRepo: page.name === 'sort' ? { items: [tr("All repo"), tr("One repo")].join(','), sel: sortScope === 'repo' ? 1 : 0,
            acts: [{ do: 'sort-scope', value: 'all' }, { do: 'sort-scope', value: 'repo' }] } : null,
        sourceList: page.name === 'repositories' ? repositoryRows(choices, selected, page.start || 0) : null,
        grid: { items: list.map((c) => tile(m, c, busy, name)).concat(shownOffers.map((o) => offerTile(m, o))),
            empty: m.connected ? tr("Nothing here") : '' }
    };
}

/* The chooser's 24 host buttons include All sources and up to two range links. */
function repositoryRows(choices, selected, start) {
    const count = 21;
    const link = (at) => ({ title: `${at + 1}–${Math.min(at + count, choices.length)} / ${choices.length}`,
        direction: at < start ? 'left' : 'right', act: { do: 'repository-page', start: at } });
    const items = [{ title: tr("All sources"), checked: !selected.length, all: true, act: { do: 'repository', id: null } }];
    if (start) {
        items.push(link(start - count));
    }
    const counts = Object.create(null);
    counts[items[0].title] = 1;
    choices.forEach((s) => {
        const name = sourceLabel(s);
        counts[name] = (counts[name] || 0) + 1;
    });
    choices.slice(start, start + count).forEach((s) => {
        const name = sourceLabel(s);
        const title = counts[name] > 1 ? `${name} (${s.id})` : name;
        items.push({ title, checked: selected.includes(s.id), act: { do: 'repository', id: s.id } });
    });
    if (start + count < choices.length) {
        items.push(link(start + count));
    }
    return items;
}

/* An offer's tag on its tile and page: Pending while it has a status (shown in full on its page), else Not owned. */
const offerTag = (o) => (o.status ? tr("Pending") : tr("Not owned"));

/* An offer's tile: its picture or letter, its source's name, its tag. */
function offerTile(m, o) {
    return Object.assign(iconOf(o), { id: `offer:${o.source}:${o.id}`, title: o.title, src: sourceNames([o], sources(m))(o),
        act: { do: 'open', page: { name: 'offer', source: o.source, id: o.id } }, sub: offerTag(o), subColor: AMBER });
}

function installedView(m) {
    const busy = busyOf(m);
    // the ones something runs or waits on first, each part in the catalog's order; the rows held (m.held) where they were drawn
    const installed = comps(m).filter((c) => c.installed);
    const all = installed.filter((c) => pending(c, busy)).concat(installed.filter((c) => !pending(c, busy)));
    const keep = (list, ids) => (!ids ? list : list.filter((c) => ids.indexOf(c.id) >= 0).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
        .concat(list.filter((c) => ids.indexOf(c.id) < 0)));
    const apps = keep(all.filter((c) => !isTool(c)), m.held && m.held.apps);
    const tools = keep(all.filter(isTool), m.held && m.held.services);
    const updates = all.filter((c) => c.status === 'update' && rowAction(c, busy) === 'install');
    const name = sourceNames(all, sources(m));
    const item = (c) => {
        const s = tileState(c, busy);
        const up = c.status === 'update' && s.badge === 'update';
        const open = { do: 'open', page: pageOf(c) };
        return Object.assign(iconOf(c), { id: c.id, title: c.title, act: open,
            sub: [up ? `${c.installed} → ${target(c)}` : `${c.installed}${isTool(c) ? tr(' · tool') : ''}`, name(c)].filter(Boolean).join(' · '), subColor: up ? BLUE : DIM,
            right: up ? 'chip:' + tr('Update') : s.sub !== tr("Installed") ? `chip:${s.sub}` : 'chevron', chipColor: up ? BLUE : s.subColor,
            chipAct: up ? { do: 'install', id: c.id } : null });
    };
    return {
        title: { text: tr("Installed") },
        subtitle: { text: `${plural(apps.length, 'app')} · ${plural(tools.length, 'tool')}` },
        updateAll: comps(m).some((c) => c.cancellable) ? button(tr("Cancel all"), { do: 'cancel-all' }, { vicon: 'back', style: 'outline' })
            : updates.length ? button(tr("Update all ({0})", updates.length), { do: 'update-all' }, { vicon: 'arrowDown', style: 'primary', color: BLUE }) : hidden,
        apps: { items: apps.map(item), empty: tr("None") },
        restartNow: restartNow(m, m.held ? m.held.restart : undefined),
        services: { items: tools.map(item), empty: tr("None"), rowH: 120 }
    };
}

function sourcesView(m) {
    const saved = sources(m);
    const all = saved || [];
    const usb = all.filter((s) => s.usb);
    const rows = usb.concat(all.filter((s) => !s.usb)).map(sourceRow);
    if (!usb.length) {
        rows.unshift({ title: 'USB', vicon: 'usb', sub: tr("Not connected"), iconColor: DIM });
    }
    return {
        note: { text: m.note || '' },
        repos: { items: rows },
        addRepo: saved ? button(tr("Add source"), { do: 'add-source' }, { vicon: 'plus', style: 'primary', color: BLUE }) : hidden
    };
}

function sourceRow(s) {
    const status = sourceState(s);
    const bad = [tr("Sign in"), tr("Error"), tr("Offline")].indexOf(status) >= 0;
    const line = [sourceChannel(s), sourceAccount(s), typeof s.components === 'number' ? plural(s.components, 'component') : '']
        .filter(Boolean).join(' · ');
    return { title: s.usb && !/^USB\b/i.test(sourceLabel(s)) ? 'USB · ' + sourceLabel(s) : sourceLabel(s), sub: bad || status === tr("Checking") ? status : line || status,
        subColor: bad ? AMBER : status === tr("Checking") ? BLUE : DIM,
        vicon: bad ? 'warning' : s.usb ? 'usb' : s.auth ? 'lock' : 'unlock', iconColor: bad ? AMBER : GREEN,
        act: { do: 'open', page: { name: 'source', id: s.id } } };
}

function storageSize(bytes) {
    if (!Number.isFinite(bytes)) return '–';
    if (bytes < 1048576) return bytes ? '< 1 MiB' : '0 MiB';
    return bytes < 1073741824 ? `${Math.floor(bytes / 1048576)} MiB` : `${(bytes / 1073741824).toFixed(1)} GiB`;
}

function storageView(m) {
    const c = (m.connected && m.st && m.st.capacity) || {};
    const u = c.uids || {};
    const values = {
        dataTitle: { text: tr("Data") + '  (/var/opt)' },
        systemTitle: { text: tr("System") + '  (/)' },
        ids: { text: u.size ? `${u.free} / ${u.size}` : '–', color: u.free === 0 ? AMBER : 'text' },
        held: { text: Number.isFinite(u.held) ? String(u.held) : '–' }
    };
    function volume(prefix, v) {
        values[prefix + 'available'] = { text: storageSize(v.available), color: v.lowSpace ? AMBER : Number.isFinite(v.available) ? GREEN : DIM };
        values[prefix + 'used'] = { text: storageSize(v.used) };
        values[prefix + 'reserved'] = { text: storageSize(v.reserved) };
        values[prefix + 'files'] = { text: Number.isFinite(v.filesFree) ? String(v.filesFree) : '–', color: v.lowFiles ? AMBER : 'text' };
    }
    volume('', c);
    volume('system_', c.system || {});
    return values;
}

function networkRows(m) {
    const rows = [];
    const add = (id, title, sub, error) => rows.push({ id, title, sub, subColor: error ? AMBER : DIM, plain: true,
        vicon: error ? 'warning' : 'route', iconColor: error ? AMBER : 'text', right: 'chevron', act: { do: 'open', page: { name: id } } });
    if (wifiOf(m)) {
        add('prefer', tr("Preferred connection"), groupLabel(m.st.uplink.preferred || ''));
    }
    const dns = dnsOf(m);
    if (dns) {
        add('dns', 'DNS', dnsLabel(dns));
    }
    const px = proxyOf(m);
    if (px) {
        add('proxy', tr("Proxy"), !px.on ? tr("Off") : px.error ? tr("Error") : px.address, px.error);
    }
    return rows;
}

function systemView(m) {
    const st = m.st;
    const unit = st && st.unit;
    const renderers = st && st.allProviders && Array.isArray(st.allProviders.renderer) ? st.allProviders.renderer : [];
    return {
        unit: { text: unit && unit.hmi ? [hmiNames([unit.hmi]), unit.firmware].filter(Boolean).join(' · ') : '' },
        versions: { text: [st && st.updater ? tr("Updater {0}", st.updater.version) : '', m.version ? tr("Store {0}", m.version) : '',
            renderers.length ? tr("Renderer {0}", renderers.map((r) => `${r.id} ${r.version}`).join(', ')) : ''].filter(Boolean).join(' · ') }
    };
}

/* Settings' Save logs (state.savedLogs: an updater that saves them), with
 * how the last save went (state.logsSave), or model.logsNote, the refusal
 * of the last press; null with an updater that does not save logs. */
function logsSaveOf(m) {
    const st = m.connected && m.st;
    if (!st || !Array.isArray(st.savedLogs)) {
        return null;
    }
    const s = st.logsSave || {};
    return m.logsNote ? { text: tr("Failed: {0}", m.logsNote), color: AMBER }
        : s.status === 'saving' ? { text: tr("Saving"), color: DIM }
            : s.status === 'saved' ? { text: tr("Logs saved"), color: GREEN }
                : s.status === 'error' ? { text: tr("Failed: {0}", s.error || ''), color: AMBER } : { text: '', color: DIM };
}

function settingsView(m) {
    const st = m.connected && m.st;
    const checking = !!(st && st.catalog && st.catalog.checking);
    const setting = (name, title, vicon, sub, subColor) => button(title, { do: 'open', page: { name } },
        { style: 'setting', vicon, sub, subColor });
    const c = st && st.capacity;
    const warning = c && capacityWarning(c);
    const space = c && Number.isFinite(c.available) ? tr("Available") + ' · ' + storageSize(c.available) : tr("Unavailable");
    const w = wifiOf(m);
    const line = w && wifiLine(w);
    const toks = tokens(m);
    const usage = statsOf(m);
    const rows = networkRows(m);
    const unit = st && st.unit;
    const logs = logsSaveOf(m);
    return {
        note: { text: restartFailed(m) || '' },
        wifi: w ? Object.assign(setting('wifi', 'Wi-Fi', 'wifi', line.text, line.color), {
            ssid: !pausedLine(w) && ['online', 'connected', 'connecting'].includes(w.link) && w.ssid,
            status: wifiLine(Object.assign({}, w, { ssid: '' })).text
        }) : hidden,
        accounts: toks ? setting('accounts', tr("Accounts"), 'accounts', accountsState(toks)) : hidden,
        phone: st && st.web && typeof st.web === 'object' ? setting('phone', tr("Phone access"), 'phone', phoneState(st.web)) : hidden,
        network: rows.length ? setting('network', tr("Network options"), 'network', rows.map((r) => r.title).join(' · ')) : hidden,
        storage: c ? setting('storage', tr("Storage"), warning ? 'warning' : 'gauge', warning || space, warning ? AMBER : DIM) : hidden,
        stats: usage ? setting('stats', tr("Share usage statistics"), 'stats', usage.on ? tr("On") : tr("Off")) : hidden,
        system: setting('system', tr("System information"), 'info',
            [unit && hmiNames([unit.hmi]), m.version && tr("Store {0}", m.version)].filter(Boolean).join(' · ')),
        logs: logs ? button(tr("Save logs"), { do: 'logs-save' }, { style: 'setting', vicon: 'arrowDown', sub: logs.text, subColor: logs.color }) : hidden,
        checkNow: st ? button(checking ? tr("Checking") : tr("Check now"), { do: 'check' },
            { vicon: 'refresh', style: 'tinted', disabled: checking, keepPlace: true }) : hidden,
        restart: restartShown(m) ? button(tr("Restart head unit"), { do: 'open', page: { name: 'confirm', kind: 'restart' } },
            { vicon: 'power', style: 'outline', disabled: !canRestart(m) }) : hidden
    };
}

/* ---- pages ---- */

function appView(m, page) {
    const c = rowOf(m, page);
    if (!c) {
        return { name: { text: tr("Not listed") }, author: { text: '' }, facts: { items: [] }, desc: { text: '' }, icon: { letter: '?' },
            instValue: { text: '' }, availLabel: { text: '' }, availValue: { text: '' }, problem: { text: '' }, note1: { text: '' }, note2: { text: '' },
            note3: { text: '' }, progress: hidden, primary: hidden, secondary: hidden };
    }
    const busy = busyOf(m);
    const s = tileState(c, busy);
    const mine = busy && busy.id === c.id;
    const src = find(sources(m), c.source);
    const avail = (c.status === 'update' || c.status === 'available') && !(c.blocked && c.installed);
    const v = {
        icon: Object.assign(iconOf(c), { badge: mine ? '' : s.badge, progress: s.progress }),
        name: { text: c.title },
        author: { text: [c.author && tr("by {0}", c.author), c.source && tr("from {0}", src ? sourceLabel(src) : c.from || c.source)].filter(Boolean).join(' · ') },
        facts: { items: [{ text: tr("Version {0}", c.version) }, c.revision && { text: tr("Commit {0}", c.revision) }, c.size && { text: size(c.size) },
            // installed under another id than its source's
            c.listedId && !c.blocked && (c.installAs || c.id) !== c.listedId && { text: `Id ${c.installAs || c.id}` },
            { text: isTool(c) ? tr("Tool") : tr("App"), color: isTool(c) ? TEAL : BLUE }, c.mguHmi && c.mguHmi.length && { text: hmiNames(c.mguHmi) },
            c.provides && { text: c.provides }].filter(Boolean) },
        // a failure in full, above the description
        desc: { text: c.description || '', lead: c.error && !mine ? tr("Failed: {0}", c.error) : '', leadColor: RED },
        // what an installed tool says is wrong (the updater's problem: mgu-render's page template)
        problem: { text: c.problem || '' },
        instLabel: { text: tr("Installed") },
        instValue: { text: c.installed || '–' },
        availLabel: { text: avail ? tr("Available") : '' },
        availValue: { text: avail ? target(c) : '', color: notForUnit(c) ? AMBER : c.status === 'update' ? BLUE : 'text' }
    };
    const notes = [];
    if (notForUnit(c)) {
        notes.push([tr("Not for this head unit"), AMBER]);
        if (c.mguHmi && c.mguHmi.length) {
            notes.push([tr("For {0}", hmiNames(c.mguHmi)), AMBER]);
        }
    }
    if (c.blocked) {
        notes.push([c.blocked, AMBER]);
    }
    if (setupable(c, busy)) {
        notes.push([tr("Needs setup"), AMBER]);
    } else if (c.pendingReboot) {
        notes.push([tr("Restart pending"), AMBER]);
        const failed = restartFailed(m);
        if (failed) {
            notes.push([failed, AMBER]);
        }
    }
    if (m.actionNote && m.actionNote.id === c.id && c.installed) {
        notes.push([actionRefusal(m.actionNote, rawComps(m)), AMBER]);
    }
    ['note1', 'note2', 'note3'].forEach((k, i) => {
        v[k] = notes[i] ? { text: String(notes[i][0]).slice(0, 80), color: notes[i][1] } : { text: '' };
    });
    v.progress = mine ? { hidden: false, label: tr(PHASE[busy.phase] || 'Installing'), value: busy.phase === 'download' ? percent(busy) : 100,
        right: busy.phase === 'download' ? `${percent(busy)} %` : '',
        sub: busy.phase === 'download' && busy.total ? tr("{0} of {1}", size(busy.progress), size(busy.total)) : '' }
        : c.queued ? { hidden: false, label: tr("Waiting"), value: 0, right: '', sub: '' } : hidden;
    const action = rowAction(c, busy);
    const retryRemove = action === 'remove' && !!c.error;
    if (retryRemove) {
        v.primary = button(tr("Try again"), { do: 'open', page: { name: 'confirm', kind: 'remove', id: c.id } },
            { vicon: 'refresh', style: 'primary', color: BLUE });
    } else if (action === 'install') {
        v.primary = button(c.error ? tr("Try again") : c.status === 'update' ? tr("Update to {0}", target(c)) : tr("Install"), { do: 'install', id: c.id },
            { vicon: c.error ? 'refresh' : 'arrowDown', style: 'primary', color: BLUE });
    } else if (action === 'setup') {
        v.primary = button(c.error ? tr("Try again") : tr("Set up"), { do: 'setup', id: c.id }, { vicon: 'refresh', style: 'primary', color: BLUE });
    } else if (c.pendingReboot && restartShown(m)) {
        v.primary = button(tr("Restart head unit"), { do: 'open', page: { name: 'confirm', kind: 'restart' } },
            { vicon: 'refresh', style: 'primary', color: BLUE, disabled: !canRestart(m) });
    } else if (undoable(c, busy)) {
        v.primary = button(tr("Undo update"), { do: 'open', page: { name: 'confirm', kind: 'undo', id: c.id } },
            { vicon: 'back', style: 'outline' });
    } else {
        v.primary = hidden;
    }
    v.secondary = removable(c, busy) && !retryRemove ? button(tr("Remove"), { do: 'open', page: { name: 'confirm', kind: 'remove', id: c.id } },
        { vicon: 'trash', style: 'outline' }) : c.cancellable ? button(tr("Cancel"), { do: 'cancel', id: c.id }, { vicon: 'back', style: 'outline' }) : hidden;
    return v;
}

function confirmView(m, page) {
    const all = comps(m);
    const c = find(all, page.id);
    const icon = c ? iconOf(c) : { vicon: { restart: 'refresh', 'account-remove': 'lock', 'code-remove': 'lock', 'wifi-forget': 'wifi' }[page.kind] || 'warning',
        kind: 'service', colors: '#3a4352,#232a35' };
    let title = '';
    let line = '';
    let now = null;
    let also = hidden;
    if (page.kind === 'remove') {
        title = c ? tr("Remove {0} {1}?", named(m, c), c.installed || '').replace(' ?', '?') : tr("Remove?");
        now = button(tr("Remove"), { do: 'remove', id: page.id }, { vicon: 'trash', style: 'primary', color: RED });
        const tools = c ? requiredAlone(all, c) : [];
        if (tools.length) {
            line = tr("Tools only it uses: {0}", tools.map((t) => `${named(m, t)} ${t.installed}`).join(', '));
            also = button(tr("Remove all"), { do: 'remove', id: page.id, tools: tools.map((t) => t.id) }, { vicon: 'trash', style: 'outline' });
        }
    } else if (page.kind === 'undo') {
        title = c ? tr("Back to {0} {1}?", named(m, c), c.previous || '').replace(' ?', '?') : tr("Undo update");
        now = button(tr("Undo update"), { do: 'undo', id: page.id }, { vicon: 'back', style: 'primary', color: BLUE });
    } else if (page.kind === 'restart') {
        title = tr("Restart head unit?");
        // greyed out as Restart head unit is
        now = button(tr("Restart"), { do: 'restart' }, { vicon: 'refresh', style: 'primary', color: BLUE, disabled: !canRestart(m) });
    } else if (page.kind === 'source-remove') {
        const s = find(sources(m), page.id);
        title = tr("Remove source?");
        line = s ? sourceLabel(s) : page.id;
        now = button(tr("Remove"), { do: 'source-remove', id: page.id }, { vicon: 'trash', style: 'primary', color: RED });
    } else if (page.kind === 'account-remove') {
        const t = find(tokens(m), page.id);
        title = tr("Remove account?");
        line = t ? [tokenLabel(t), tokenSources(t, sources(m))].filter(Boolean).join(' · ') : page.id;
        now = button(tr("Remove"), { do: 'account-remove', id: page.id }, { vicon: 'trash', style: 'primary', color: RED });
    } else if (page.kind === 'code-remove') {
        const s = find(sources(m), page.source);
        const code = s && (s.codes || []).find((c) => c.id === page.id);
        title = tr("Remove licence code?");
        line = [code ? codeLabel(code) : '', s ? sourceLabel(s) : ''].filter(Boolean).join(' · ');
        now = button(tr("Remove"), { do: 'code-remove', source: page.source, id: page.id }, { vicon: 'trash', style: 'primary', color: RED });
    } else if (page.kind === 'wifi-forget') {
        title = tr("Forget network?");
        line = page.ssid;
        now = button(tr("Forget"), { do: 'wifi-forget', ssid: page.ssid }, { vicon: 'trash', style: 'primary', color: RED });
    }
    return { icon, title: { text: title }, text: { text: line }, now, also, later: button(tr("Cancel"), { do: 'back' }, { vicon: 'back', style: 'outline' }),
        note: { text: '' } };
}

function sourceView(m, id) {
    const s = find(sources(m), id);
    if (!s) {
        return { name: { text: tr("Not listed") }, state: { text: '' }, facts: { items: [] }, desc: { text: '' }, appLabel: { text: '' },
            appQr: { text: '' }, appUrl: { text: '' }, codes: { items: [], empty: '' }, codeNote: { text: '' }, addCode: hidden, remove: hidden };
    }
    const r = sourceRow(s);
    const app = m.st && m.st.signinApp;
    const signedIn = (tokens(m) || []).some((t) => !t.rejected);
    const installUrl = s.status === 'auth-needed' && app && app.installUrl && signedIn ? String(app.installUrl) : '';
    // an updater before codes has none
    const codes = Array.isArray(s.codes) ? s.codes : null;
    const note = m.codeNote && m.codeNote.source === s.id ? m.codeNote : null;
    return {
        icon: { vicon: r.vicon, kind: 'service', colors: r.vicon === 'warning' ? '#ffc04d,#c98a12' : '#3a4352,#232a35' },
        name: { text: sourceLabel(s) },
        state: { text: sourceState(s), color: r.subColor },
        facts: { items: [sourceChannel(s) && { text: sourceChannel(s) }, sourceAccount(s) && { text: sourceAccount(s) },
            typeof s.components === 'number' && { text: plural(s.components, 'component') }].filter(Boolean) },
        desc: { text: s.error ? String(s.error) : '' },
        panel: { hidden: !installUrl && !codes },
        appLabel: { text: installUrl ? tr("Install on GitHub") : '' },
        appQr: { text: installUrl },
        appUrl: { text: installUrl },
        codes: { items: (codes || []).map((c) => ({ id: c.id, title: codeLabel(c), sub: codeState(c), subColor: c.ok === false ? AMBER : DIM, plain: true,
            vicon: 'lock', iconColor: c.ok === false ? AMBER : 'text', right: 'chevron',
            act: { do: 'open', page: { name: 'confirm', kind: 'code-remove', source: s.id, id: c.id } } })), empty: '' },
        codeNote: { text: note ? note.text : '', color: note && !note.error ? DIM : AMBER },
        addCode: codes && m.connected ? button(tr("Add licence code"), { do: 'code-add', source: s.id }, { vicon: 'plus', style: 'outline' }) : hidden,
        remove: sourceActions(s).remove ? button(tr("Remove"), { do: 'open', page: { name: 'confirm', kind: 'source-remove', id: s.id } },
            { vicon: 'trash', style: 'outline' }) : hidden
    };
}

function offerView(m, page) {
    const o = offerOf(m, page);
    if (!o) {
        return { name: { text: tr("Not listed") }, author: { text: '' }, facts: { items: [] }, desc: { text: '' }, status: hidden,
            icon: { letter: '?' }, panel: hidden, qrLabel: { text: '' }, qr: { text: '' }, note: { text: '' }, code: hidden };
    }
    const src = find(sources(m), o.source);
    const note = !o.status && m.codeNote && m.codeNote.source === o.source ? m.codeNote : null;
    return {
        icon: iconOf(o),
        name: { text: o.title },
        author: { text: [o.author && tr("by {0}", o.author), tr("from {0}", src ? sourceLabel(src) : o.from || o.source)].filter(Boolean).join(' · ') },
        facts: { items: [{ text: offerTag(o), color: AMBER }, { text: isTool(o) ? tr("Tool") : tr("App"), color: isTool(o) ? TEAL : BLUE },
            o.mguHmi && o.mguHmi.length && { text: hmiNames(o.mguHmi) }].filter(Boolean) },
        desc: { text: o.description || '' },
        // an offer with a status (one its owner has a code for) shows only that status
        status: o.status ? { hidden: false, text: o.status } : hidden,
        panel: { hidden: false },
        qrLabel: { text: o.buyUrl && !o.status ? tr("Scan to buy") : '' },
        qr: { text: (!o.status && o.buyUrl) || '' },
        note: { text: note ? note.text : '', color: note && !note.error ? DIM : AMBER },
        // codes go to an https source; an updater before codes has none to add to
        code: !o.status && src && Array.isArray(src.codes) && m.connected ? button(tr("Enter licence code"), { do: 'code-add', source: o.source },
            { vicon: 'plus', style: 'primary', color: BLUE }) : hidden
    };
}

function accountsView(m) {
    const toks = tokens(m) || [];
    const note = m.accountsNote || { text: '', error: false };
    return {
        status: { text: note.text, color: note.error ? AMBER : DIM },
        list: { items: toks.map((t) => ({ id: t.id, title: tokenLabel(t), sub: tokenState(t), subColor: t.rejected ? RED : DIM,
            letter: tokenLabel(t)[0], colors: colors(t.id), kind: 'service', right: 'chevron',
            act: { do: 'open', page: { name: 'confirm', kind: 'account-remove', id: t.id } } })), empty: tr("None") },
        // Sign in with GitHub only with the updater's GitHub App (state.signin)
        signIn: m.st && m.st.signin === true ? button(tr("Sign in with GitHub"), { do: 'sign-in' }, { vicon: 'plus', style: 'primary', color: BLUE }) : hidden,
        addToken: m.connected && m.st ? button(tr("Add token"), { do: 'add-token' }, { vicon: 'plus', style: 'outline' }) : hidden
    };
}

/* A GitHub repo being added: what it can be added on; while no token
 * reaches it, Sign in with GitHub and Add token (whose status shows here). */
function pickView(m) {
    const pick = m.pick || { repo: '', probe: null };
    if (pick.selected) {
        return { title: { text: pick.probe.name || pick.repo }, status: { text: pick.selected, color: DIM },
            list: hidden, signIn: hidden, addToken: hidden, retry: hidden };
    }
    const probe = pick.probe;
    const auth = !!probe && probe.status === 'auth-needed';
    const note = m.accountsNote || { text: '', error: false };
    const status = auth && pick.tokenNote && note.text ? note.text : probeStatus(probe);
    const icons = { releases: 'arrowDown', tags: 'tag', branch: 'branch' };
    const items = pickOptions(probe).map((o) => ({
        title: o.label, plain: true, vicon: icons[o.channel], iconColor: BLUE, right: 'chevron',
        act: o.channel === 'branch' ? { do: 'open', page: { name: 'branches' } } : { do: 'pick', channel: o.channel }
    }));
    const failed = !!probe && probe.status !== 'ok' && !auth;
    return {
        title: { text: (probe && probe.name) || pick.repo },
        status: { text: status, color: !probe ? BLUE : probe.status === 'ok' && !status ? DIM : AMBER },
        list: { items },
        signIn: auth && m.st && m.st.signin === true ? button(tr("Sign in with GitHub"), { do: 'sign-in' }, { vicon: 'plus', style: 'primary', color: BLUE }) : hidden,
        addToken: auth && m.connected ? button(tr("Add token"), { do: 'pick-add-token' }, { vicon: 'plus', style: 'outline' }) : hidden,
        retry: failed ? button(tr("Try again"), { do: 'pick-retry' }, { vicon: 'refresh', style: 'outline' }) : hidden
    };
}

function branchesView(m, page) {
    const pick = m.pick || {};
    const query = pick.query || '';
    const branches = pickOptions(pick.probe, true);
    const needle = query.toLowerCase();
    const matches = branches.filter((o) => o.label.toLowerCase().includes(needle));
    // Twelve host buttons at this depth include Search, two range links, Back and the four tabs.
    const count = 4;
    const start = page.start || 0;
    const range = (at, vicon) => {
        if (at < 0 || at >= matches.length) return hidden;
        const end = Math.min(at + count, matches.length);
        const label = end === at + 1 ? String(end) : `${at + 1}–${end}`;
        return button(`${label} / ${matches.length}`, { do: 'branch-page', start: at }, { vicon });
    };
    return {
        title: { text: tr("Branch") + ' · ' + ((pick.probe && pick.probe.name) || pick.repo || '') },
        list: { items: matches.slice(start, start + count).map((o) => ({ title: o.label, sub: o.sub === tr("Default branch") ? o.sub : '', plain: true,
            vicon: 'branch', iconColor: 'text', right: 'chevron', act: { do: 'pick', channel: o.channel } })), empty: tr("Nothing here") },
        search: branches.length > 1 ? button(query || tr("Find branch"), { do: 'find-branch' },
            { vicon: query ? 'close' : 'search', style: pick.searchError ? 'setting' : 'tinted', sub: pick.searchError, subColor: AMBER }) : hidden,
        prev: range(start - count, 'back'),
        next: range(start + count, 'forward')
    };
}

function loginView(m) {
    const reported = m.connected && m.st ? m.st.login : null;
    const login = m.login && m.login.waiting ? null : reported;
    const code = loginCode(login);
    const status = loginStatus(login, m.login && m.login.refusal);
    return {
        qr: { text: code ? login.url : '' },
        code: { text: code },
        url: { text: code ? login.url : '' },
        status: { text: status, color: (m.login && m.login.refusal) || (login && login.status !== 'pending' && login.status !== 'done') ? AMBER : DIM },
        cancel: button(tr("Cancel"), { do: 'sign-in-cancel' }, { style: 'outline' })
    };
}

const masked = (t, kind) => (kind === 'password' ? '·'.repeat(Math.min(24, t.length))
    : t.length <= 4 ? t : '·'.repeat(Math.min(24, t.length - 4)) + t.slice(-4));

function typeView(m, page) {
    const text = page.text || '';
    const short = page.min && text.length < page.min ? tr(" · at least {0} characters", page.min) : '';
    return {
        title: { text: page.title || '' },
        field: { text: page.secret ? masked(text, page.secret) : text, label: page.label ? page.label + short : '' },
        keyboard: { layout: page.layout || 'url', shift: !!page.shift, symbols: !!page.symbols, sym: !!page.sym, go: page.go || 'OK' }
    };
}

/* A key pressed on the type page: its text, Shift and the symbols page
 * follow it; true for the Enter key once the text has min characters. */
function typeKey(page, key) {
    if (key === (page.go || 'OK')) {
        return (page.text || '').length >= (page.min || 0);
    }
    if (key === 'Shift') {
        page.shift = !page.shift;
    } else if (key === '#+=' || key === 'abc') {
        page.sym = key === '#+=';
    } else if (key === 'Delete') {
        page.text = (page.text || '').slice(0, -1);
    } else {
        // a key that would go past max types nothing (the URL keys type several characters)
        const text = page.text || '', add = key === 'Space' ? ' ' : key;
        if (text.length + add.length <= (page.max || 300)) {
            page.text = text + add;
        }
    }
    return false;
}

function phoneView(m) {
    const web = m.connected && m.st && m.st.web && typeof m.st.web === 'object' ? m.st.web : null;
    const address = web ? phoneAddress(web, m.webText) : { qr: '', text: '' };
    return {
        toggleRow: { items: web ? [{ id: 'phone', title: tr("Phone access"), sub: phoneState(web), plain: true, vicon: 'phone', iconColor: 'text',
            right: `toggle:${web.enabled ? 'on' : 'off'}`, act: { do: 'phone' } }] : [] },
        url: { text: address.text },
        error: { text: web && web.error ? String(web.error) : '' },
        qr: { text: address.qr }
    };
}

/* The updater's proxy setting, null with an updater before 0.8.27. */
function proxyOf(m) {
    const p = m.connected && m.st && m.st.proxy;
    return p && typeof p === 'object' ? p : null;
}

function dnsOf(m) {
    return m.connected && m.st && m.st.uplink && m.st.uplink.dns;
}

function dnsLabel(server) {
    return { network: tr("Network (recommended)"), google: 'Google', cloudflare: 'Cloudflare', quad9: 'Quad9',
        custom: tr("Custom") }[server] || server;
}

function dnsView(m) {
    const current = dnsOf(m);
    const test = current && m.st.dnsTest;
    const busy = test === 'checking';
    const custom = current && /^[0-9]/.test(current);
    const status = !current ? tr("Waiting") : busy ? tr("Checking") : m.dnsNote || (test === 'connected' ? tr("Connected") : '');
    const items = current ? ['network', 'google', 'cloudflare', 'quad9', 'custom'].map((server) => {
        const selected = server === current || (server === 'custom' && custom);
        return { id: server, title: dnsLabel(server), sub: server === 'custom' && custom ? current : '', plain: true,
            vicon: server === 'custom' ? 'wrench' : 'route', iconColor: 'text',
            right: selected ? 'chip:' + tr("In use") : server === 'custom' ? 'chevron' : '', chipColor: GREEN,
            act: busy || server === current ? null : { do: 'dns-set', server } };
    }) : [];
    if (current) {
        items.push({ id: 'test', title: tr("Test connection"), sub: '', plain: true, vicon: 'refresh', iconColor: 'text',
            act: busy ? null : { do: 'dns-test' } });
    }
    return { rows: { items, empty: '' }, status: { text: status, color: m.dnsNote ? AMBER : test === 'connected' ? GREEN : DIM } };
}

function proxyView(m) {
    const p = proxyOf(m) || { on: false };
    return {
        rows: { items: [
            { id: 'proxy', title: tr("Proxy"), sub: '', plain: true, vicon: 'route', iconColor: 'text',
                right: `toggle:${p.on ? 'on' : 'off'}`, act: { do: 'proxy-toggle' } },
            { id: 'address', title: tr("Address"), sub: p.on && p.address ? `${p.kind}://${p.address}` : tr("None"), plain: true,
                vicon: 'wrench', iconColor: 'text', right: 'chevron', act: { do: 'proxy-edit' } }], empty: '' },
        error: { text: String(m.proxyNote || p.error || '').slice(0, 200) }
    };
}

/* ---- usage statistics (state.stats) ---- */

/* The updater's usage statistics ({ on }), null with an updater that sends none. */
function statsOf(m) {
    const s = m.connected && m.st && m.st.stats;
    return s && typeof s === 'object' && typeof s.on === 'boolean' ? s : null;
}
function statsView(m) {
    const s = statsOf(m) || { on: false };
    return {
        rows: { items: [{ id: 'stats', title: tr("Share anonymous usage statistics"), sub: '', plain: true, vicon: 'gauge', iconColor: 'text',
            right: `toggle:${s.on ? 'on' : 'off'}`, act: { do: 'stats-toggle' } }], empty: '' },
        about: { text: [tr("The Store sends anonymous usage statistics once a day, such as which apps and public sources are used and the head unit's software version, to help improve it. Nothing that identifies you or your car is collected."),
            tr("You can turn this off here. Questions: {0}", 'github.com/robertnisipeanu/mgu-store')].join('\n') }
    };
}

/* ---- the uplink: Wi-Fi and the preferred connection (state.uplink, mgu-uplink 0.7.0's status.json) ---- */

/* The uplink's Wi-Fi (status.json's wifi), null without it (an uplink before
 * 0.7.0, or not on auto): the Wi-Fi row, its pages and the preferred
 * connection show only with it. */
function wifiOf(m) {
    const u = m.connected && m.st && m.st.uplink;
    return u && u.wifi && typeof u.wifi === 'object' ? u.wifi : null;
}
/* Its state line: [text, colour]. */
function wifiState(w) {
    const at = w.ssid ? ` · ${w.ssid}` : '';
    if (w.link === 'unavailable') {
        return [tr("Unavailable"), DIM];
    }
    if (w.link === 'failed') {
        return [tr("Failed"), AMBER];
    }
    if (w.error && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) {
        return [tr("Error"), AMBER];
    }
    return { online: [tr("Online{0}", at), GREEN], connected: [tr("Connected{0}", at), BLUE], connecting: [tr("Connecting{0}", at), BLUE],
        off: [tr("Not used"), DIM] }[w.link] || [tr("Not connected"), DIM];
}
/* Wi-Fi's line in Settings and on the widget screens: { text, short (without
 * the band, for a widget row's narrow column), color }. */
function wifiLine(w) {
    const s = wifiState(w);
    const paused = pausedLine(w);
    return { text: paused || [s[0], bandOf(w)].filter(Boolean).join(' · '), short: paused || s[0], color: paused ? DIM : s[1] };
}
const PROJECTION = { carplay: 'CarPlay', 'android-auto': 'Android Auto' };
/* While wireless CarPlay or Android Auto keeps the uplink from searching for
 * its networks by itself (mgu-uplink 0.7.5's wifi.paused) and Wi-Fi is not
 * joined: that line; '' otherwise. */
function pausedLine(w) {
    const name = w.enabled && PROJECTION[w.paused];
    return name && ['online', 'connected', 'connecting'].indexOf(w.link) < 0 ? tr("Paused for wireless {0}", name) : '';
}
/* The band of the access point joined (mgu-uplink 0.7.5's wifi.freq, MHz)
 * while Wi-Fi is joined; '' without it. */
function bandOf(w) {
    const f = w.freq;
    if (['online', 'connected'].indexOf(w.link) < 0 || typeof f !== 'number') {
        return '';
    }
    return f >= 2400 && f < 2500 ? tr("2.4 GHz") : f >= 4900 && f < 5900 ? tr("5 GHz") : '';
}
/* Joined on 5 GHz to a network not seen on 2.4 GHz, with Allow 5 GHz off
 * (mgu-uplink 0.7.6's wifi.fiveOnly): what to do about it; '' otherwise. */
function bandNote(w) {
    if (!w.fiveOnly || ['online', 'connected'].indexOf(w.link) < 0) {
        return '';
    }
    return /iphone/i.test(w.ssid || '') ? tr("On the iPhone, turn on Maximize Compatibility") : tr("This network is 5 GHz only: CarPlay audio may drop");
}
const strength = (dbm) => (typeof dbm !== 'number' ? null : dbm >= -60 ? [tr("Strong"), GREEN] : dbm >= -72 ? [tr("Good"), BLUE] : [tr("Weak"), AMBER]);
const scanningOf = (w) => !!(w.scanning || w.link === 'scanning');

/* The networks while Wi-Fi is on: the one joined first, then the latest
 * scan's (strongest first), then saved ones out of range. */
function wifiNets(w) {
    if (!w.enabled) {
        return [];
    }
    const scan = (Array.isArray(w.networks) ? w.networks : []).filter((n) => n && n.ssid);
    const away = (Array.isArray(w.saved) ? w.saved : []).filter((s) => !scan.some((n) => n.ssid === s)).map((ssid) => ({ ssid, saved: true, away: true }));
    return scan.filter((n) => n.current).concat(scan.filter((n) => !n.current), away);
}

/* A network's line (its state, signal and band; short without the band) and what a tap on it does:
 * joins a saved or open one, or asks a secured one's password; nothing for
 * the one joined or one out of range. */
function netLine(w, n) {
    const q = strength(n.signal);
    const joined = n.current && (w.link === 'connected' || w.link === 'online');
    const status = n.away ? tr("Saved · not in range") : n.current ? { online: tr("Online"), connected: tr("Connected"), connecting: tr("Connecting") }[w.link] || tr("Saved")
        : n.saved ? tr("Saved") : n.secure ? tr("Secured") : tr("Open");
    const act = n.away || joined ? null : n.saved || !n.secure ? { do: 'wifi-join', ssid: n.ssid } : { do: 'wifi-password', ssid: n.ssid };
    return { text: [status, q && q[0], joined && bandOf(w)].filter(Boolean).join(' · '), short: [status, q && q[0]].filter(Boolean).join(' · '),
        color: q ? q[1] : DIM, act };
}

/* A network's row; a saved one has Forget. */
function netRow(w, n) {
    const line = netLine(w, n);
    const act = line.act;
    return { id: n.ssid, title: n.ssid, sub: line.text, subColor: n.current ? GREEN : DIM, plain: true,
        vicon: n.secure && !n.saved ? 'lock' : 'wifi', iconColor: line.color, act,
        right: n.saved ? 'chip:' + tr('Forget') : act ? 'chevron' : '', chipColor: DIM,
        chipAct: n.saved ? { do: 'open', page: { name: 'confirm', kind: 'wifi-forget', ssid: n.ssid } } : null };
}

/* The preferred connection's choices (mgu-uplink's groups, in its order) and the device kinds each covers. */
const GROUPS = [['', 'Automatic', []], ['wifi', 'Wi-Fi', ['wifi']], ['usb', 'USB', ['usb', 'usbecm']], ['phone', 'Phone', ['rndis', 'ncm', 'iphone']]];
const groupLabel = (g) => tr((GROUPS.find((x) => x[0] === g) || [g, g])[1]);
const groupOf = (kind) => (GROUPS.find((x) => x[2].indexOf(kind) >= 0) || [kind])[0];
function wifiView(m) {
    // without the uplink's state (it restarts) the page waits, its controls off
    const waiting = !wifiOf(m);
    const w = wifiOf(m) || { enabled: false, link: 'off' };
    const s = waiting ? [tr("Waiting"), DIM] : wifiState(w);
    const nets = wifiNets(w);
    const scanning = scanningOf(w);
    const dbm = typeof w.signal === 'number' ? `${w.signal} dBm` : '';
    return {
        subtitle: { text: !w.enabled || w.link === 'unavailable' || w.link === 'failed' ? '' : scanning ? tr("Scanning")
            : pausedLine(w) || plural(nets.length, 'network') },
        networks: { items: nets.map((n) => netRow(w, n)),
            empty: waiting ? tr("Waiting") : !w.enabled ? tr("Not used") : w.link === 'unavailable' ? tr("Unavailable") : scanning ? tr("Scanning") : tr("No networks") },
        state: { text: s[0], color: s[1] },
        info: { text: [w.ip && `IP ${w.ip}`, dbm].filter(Boolean).join(' · ') },
        note: { text: String(m.uplinkNote || w.error || bandNote(w)).slice(0, 160) },
        // Allow 5 GHz, with an uplink that has it (mgu-uplink 0.7.6's wifi.allow5ghz)
        allow5: { items: !waiting && w.enabled && typeof w.allow5ghz === 'boolean' ? [{ id: 'allow5', title: tr("Allow 5 GHz"), sub: tr("May cause CarPlay issues"), subColor: DIM, plain: true,
            vicon: 'wifi', iconColor: 'text', right: `toggle:${w.allow5ghz ? 'on' : 'off'}`, act: { do: 'wifi-5ghz' } }] : [] },
        power: w.enabled ? button(tr("Don't use Wi-Fi"), { do: 'wifi-power' }, { vicon: 'wifi', style: 'outline' })
            : button(tr("Use Wi-Fi"), { do: 'wifi-power' }, { vicon: 'wifi', style: 'primary', color: GREEN, disabled: waiting }),
        scan: button(scanning ? tr("Scanning") : tr("Scan"), { do: 'wifi-scan' }, { vicon: 'refresh', style: 'outline',
            disabled: !w.enabled || scanning || w.link === 'unavailable' || w.link === 'failed' })
    };
}

/* The group of the device the uplink uses, null without one. */
function groupInUse(m) {
    const u = (m.connected && m.st && m.st.uplink) || {};
    return u.device ? groupOf(u.device.kind) : null;
}

/* The preferred connection's status line: the uplink's refusal of the last
 * request, else what it is online or connecting through. */
function preferStatus(m) {
    const u = (m.connected && m.st && m.st.uplink) || {};
    const using = groupInUse(m);
    return m.uplinkNote || (using ? tr("{0} through {1}", u.state === 'online' ? tr("Online") : tr("Connecting"), groupLabel(using)) : tr("Offline"));
}

/* The connection the uplink tries first; the others follow as fallbacks. */
function preferView(m) {
    const u = (m.connected && m.st && m.st.uplink) || {};
    const preferred = u.preferred || '';
    const using = groupInUse(m);
    return {
        status: { text: preferStatus(m), color: m.uplinkNote ? AMBER : DIM },
        list: { items: GROUPS.map(([group, label]) => ({ id: group || 'auto', title: tr(label), sub: group && group === using ? tr("In use") : '', plain: true,
            vicon: { '': 'route', usb: 'usb', wifi: 'wifi' }[group] || 'phone', iconColor: 'text',
            right: group === preferred ? 'chip:' + tr('Preferred') : '', chipColor: GREEN,
            act: group === preferred ? null : { do: 'uplink-prefer', kind: group } })), empty: '' },
        // Phone over USB, with an uplink that has it (mgu-uplink 0.7.7's usbPhone)
        usbPhone: { items: typeof u.usbPhone === 'boolean' ? [{ id: 'usbPhone', title: tr("Phone over USB"), plain: true,
            vicon: 'usb', iconColor: 'text', right: `toggle:${u.usbPhone ? 'on' : 'off'}`, act: { do: 'usb-phone' } }] : [] }
    };
}

/* The screen and its values for the page on top. */
function view(m) {
    const page = m.stack[m.stack.length - 1] || { name: 'main' };
    const tabSel = Math.max(0, TABS.indexOf(m.tab));
    let screen = page.name === 'main' ? m.tab : page.name;
    let values;
    switch (screen) {
    case 'repositories':
    case 'store':
        screen = 'store';
        values = storeView(m, page);
        break;
    case 'installed': values = installedView(m); break;
    case 'sources': values = sourcesView(m); break;
    case 'network': values = { rows: { items: networkRows(m) } }; break;
    case 'system': values = systemView(m); break;
    case 'settings': values = settingsView(m); break;
    case 'app': values = appView(m, page); break;
    case 'confirm': values = confirmView(m, page); break;
    case 'source': values = sourceView(m, page.id); break;
    case 'offer': {
        // a code unlocked it: the component's page in its place
        const c = !offerOf(m, page) && unlockedOf(m, page);
        if (c) {
            screen = 'app';
            values = appView(m, pageOf(c));
        } else {
            values = offerView(m, page);
        }
        break;
    }
    case 'accounts': values = accountsView(m); break;
    case 'pick': values = pickView(m); break;
    case 'branches': values = branchesView(m, page); break;
    case 'login': values = loginView(m); break;
    case 'phone': values = phoneView(m); break;
    case 'type': values = typeView(m, page); break;
    case 'wifi': values = wifiView(m); break;
    case 'prefer': values = preferView(m); break;
    case 'dns': values = dnsView(m); break;
    case 'proxy': values = proxyView(m); break;
    case 'storage': values = storageView(m); break;
    case 'stats': values = statsView(m); break;
    default: screen = 'store'; values = storeView(m, page);
    }
    values.nav = nav(m, tabSel);
    if (values.back === undefined) {
        values.back = { act: { do: 'back' } };
    }
    return { screen, values };
}

/* The picture files visible on a screen (components[].icon). With the laid-out
 * screen st, only non-hidden components and visible grid/list rows are included. */
function icons(v, st) {
    const out = [];
    const seen = new Set();
    const add = (x) => {
        if (x && typeof x.icon === 'string' && x.icon.indexOf('key:') === 0) {
            const f = x.icon.slice(4);
            if (!seen.has(f)) {
                seen.add(f);
                out.push(f);
            }
        }
    };
    if (st && Array.isArray(st.components)) {
        st.components.forEach((c) => {
            const o = c.opts;
            if (!o || o.hidden) {
                return;
            }
            if (c.gpu === 'appGrid') {
                const g = gridView(c, o);
                g.all.slice(g.first * g.cols, g.end * g.cols).forEach(add);
            } else if (c.gpu === 'appList') {
                const lv = listView(c, o);
                lv.all.slice(lv.first, lv.end).forEach(add);
            } else {
                add(o);
            }
        });
    } else {
        Object.keys(v.values).forEach((k) => {
            const o = v.values[k];
            add(o);
            (o && Array.isArray(o.items) ? o.items : []).forEach(add);
        });
    }
    return out;
}

module.exports = { view, icons, typeKey, offerTag, wifiOf, dnsOf, dnsLabel, dnsView, proxyOf, statsOf, logsSaveOf, TABS, FILTERS, restartShown, canRestart,
    wifiLine, wifiNets, netLine, bandNote, scanningOf, GROUPS, groupLabel, groupInUse, preferStatus };
