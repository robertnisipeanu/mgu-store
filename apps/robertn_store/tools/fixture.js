'use strict';
/**
 * An updater state with one of everything the Store shows (a running
 * download, an update, a branch's new commit, a queued install, a failure,
 * a restart pending, a component for the other head unit, a second
 * renderer, a USB stick, a source that needs a sign-in, accounts, the phone
 * page, the uplink's Wi-Fi; offers and an https source's codes over it), and the Store's drawn screens over it (the keyboard's and Wi-Fi's pages too), for tools/test_screens.js
 * and tools/shots.js.
 */

const comp = (o) => Object.assign({ kind: 'app', installed: null, size: null, status: 'available', source: 'mgu-store',
    build: null, optional: false, uninstallable: true, revision: null, mguHmi: ['ID7', 'ID8'], compat: 'yes', provides: null,
    service: null, pendingReboot: false, queued: false, error: null }, o);

/* An updater error of about 200 characters. */
const LONG_ERROR = 'the build failed (exit 1): no oap-sdk donor among the installed apps carries OnlineApp.js, ' +
    'so robertn_doom@1.0.1 cannot be linked; install any stock app again, or another app that ships the SDK';

function state() {
    return {
        type: 'state', updater: { version: '0.4.0' }, online: true, privacy: 'patched',
        unit: { hmi: 'ID7', firmware: 'BMW MGU P18_23w44.2-1-3 mgu-high' },
        allProviders: { renderer: [{ id: 'mgu-renderd', version: '1.1.0' }] },
        catalog: { commit: 'x', checkedAt: Date.UTC(2026, 9, 26, 12, 2), checking: false, error: null },
        sources: [
            { id: 'mgu-store', type: 'github', label: 'robertnisipeanu/mgu-store', builtin: true, usb: false, channel: 'releases',
                status: 'ok', error: null, auth: { kind: 'github', token: '3f9a01c2', login: 'robertn' }, checkedAt: 1, components: 6 },
            { id: 'idrive7-apps', type: 'github', label: 'cauliflower/idrive7-apps', builtin: false, usb: false, channel: 'branch:main',
                status: 'ok', error: null, auth: null, checkedAt: 1, components: 4 },
            { id: 'car-apps', type: 'github', label: 'IterioDev/car-apps', builtin: false, usb: false, channel: 'releases',
                status: 'auth-needed', error: 'no account reaches IterioDev/car-apps', auth: null, checkedAt: 1, components: 0 },
            { id: 'usb:STICK', type: 'usb', label: 'USB STICK', builtin: false, usb: true, channel: null,
                status: 'ok', error: null, auth: null, checkedAt: 1, components: 2 }
        ],
        tokens: [
            { id: '3f9a01c2', kind: 'github', label: 'robertn', login: 'robertn', addedAt: 1, rejected: false, usedBy: ['mgu-store'] },
            { id: '0badc0de', kind: 'github', label: null, login: null, addedAt: 1, rejected: true, usedBy: [] }
        ],
        signin: true,
        signinApp: { installUrl: 'https://github.com/apps/mgu-store/installations/new' },
        login: null,
        web: { enabled: false, urls: [], error: null },
        proxy: { on: false, kind: null, address: null, auth: false, error: null },
        uplink: { device: { kind: 'wifi', name: 'Mario iPhone' }, state: 'online', error: null, preferred: 'wifi', usbPhone: true,
            wifi: { enabled: true, link: 'online', ssid: 'Mario iPhone', ip: '172.20.10.3', signal: -52, scanning: false, error: null, allow5ghz: false,
                networks: [{ ssid: 'Mario iPhone', signal: -52, secure: true, saved: true, current: true },
                    { ssid: 'FRITZ!Box 7590 XY', signal: -58, secure: true, saved: false, current: false },
                    { ssid: 'Cafe Free WiFi', signal: -70, secure: false, saved: false, current: false },
                    { ssid: 'Telekom_FON', signal: -81, secure: false, saved: false, current: false }],
                saved: ['Mario iPhone', 'Home'] } },
        busy: { id: 'doom', op: 'install', phase: 'download', progress: 874512, total: 2080457 },
        rebooting: false,
        rebootError: null,
        savedLogs: [],
        logsSave: null,
        components: [
            comp({ id: 'robertn_store', title: 'Store', version: '0.7.0', installed: '0.7.0', status: 'installed', uninstallable: false }),
            comp({ id: 'doom', title: 'DOOM', version: '1.0.1', installed: '1.0.0', status: 'update', size: 2080457, source: 'idrive7-apps' }),
            comp({ id: 'gauges', title: 'Gauges', version: '1.2.0', installed: '1.2.0', status: 'update', revision: 'a1b2c3d',
                source: 'idrive7-apps', build: 'unit', author: 'robertn', description: 'Speed, revs, temperatures and boost as gauges, ' +
                'laid out the way you pick.' }),
            comp({ id: 'car_vitals', title: 'M Vitals', version: '2.1.0', status: 'available', size: 412000, source: 'idrive7-apps' }),
            comp({ id: 'extended_dashboard', title: 'Extended dashboard', version: '1.3.0', installed: '1.2.0', status: 'update',
                queued: true, cancellable: true, source: 'idrive7-apps' }),
            comp({ id: 'oap-cardash', title: 'Car Data', version: '1.1.4', status: 'available', mguHmi: ['ID8'], compat: 'no',
                source: 'usb:STICK', size: 920000 }),
            comp({ id: 'drive_recorder', title: 'Drive Recorder', version: '1.0.6', status: 'available', source: 'usb:STICK', size: 210000 }),
            comp({ id: 'vehicle_control', title: 'Vehicle control', version: '1.0.0', installed: '1.0.0', status: 'installed',
                error: 'the build failed (exit 3)', source: 'mgu-store' }),
            comp({ id: 'mgu-updater', kind: 'tool', title: 'Updater', version: '0.4.0', installed: '0.4.0', status: 'installed',
                uninstallable: false }),
            comp({ id: 'mgu-uplink', kind: 'tool', title: 'Network driver', version: '0.4.0', installed: '0.4.0', status: 'installed',
                optional: true, previous: '0.3.2' }),
            comp({ id: 'mgu-render', kind: 'tool', title: 'Renderer', version: '0.1.0', status: 'available', optional: true,
                provides: 'renderer', size: 140000 }),
            comp({ id: 'mgu-renderd', kind: 'tool', title: 'GPU renderer', version: '1.1.0', installed: '1.1.0', status: 'installed',
                provides: 'renderer', source: 'usb:STICK' }),
            comp({ id: 'display-bridge', kind: 'tool', title: 'Display bridge', version: '0.2.3', installed: '0.2.3', status: 'installed',
                pendingReboot: true })
        ]
    };
}

/* The drawn screens: [name, model overrides, state overrides]. */
function screens() {
    const st = state();
    const signing = Object.assign({}, st, { login: { url: 'https://github.com/login/device', code: 'WDJB-MJHT',
        expiresAt: 0, status: 'pending', error: null } });
    const webOn = Object.assign({}, st, { web: { enabled: true, urls: ['http://172.16.222.97:8470/'], error: null } });
    const main = [{ name: 'main' }];
    const low = Object.assign(idleSt(st), { capacity: { available: 734003200, used: 9663676416, reserved: 268435456,
        lowSpace: true, filesFree: 91302, uids: { size: 248, free: 0, held: 220 } } });
    const storage = Object.assign({}, low, { capacity: {
        available: 5368709120, used: 9663676416, reserved: 268435456, filesFree: 91302, uids: { size: 248, free: 220, held: 0 },
        system: { available: 9437184, used: 1981808640, reserved: 67108864, filesFree: 124555, lowSpace: true }
    } });
    low.components.forEach((c) => { c.error = null; });
    return [
        ['store', { tab: 'store', stack: main }],
        ['store-apps', { tab: 'store', filter: 'app', stack: main, focus: 10 }],
        ['store-tools', { tab: 'store', filter: 'tool', stack: main }],
        ['repositories', { stack: main.concat([{ name: 'repositories' }]), sourceFilter: ['idrive7-apps'], focus: 2 }],
        ['store-repository', { sourceFilter: ['mgu-store'], stack: main, focus: 8 }],
        ['app-update', { stack: main.concat([{ name: 'app', id: 'gauges' }]) }],
        ['app-downloading', { stack: main.concat([{ name: 'app', id: 'doom' }]) }],
        ['app-queued', { stack: main.concat([{ name: 'app', id: 'extended_dashboard' }]) }],
        ['app-incompatible', { stack: main.concat([{ name: 'app', id: 'oap-cardash' }]) }],
        ['app-renderer', { stack: main.concat([{ name: 'app', id: 'mgu-render' }]) }],
        ['confirm-remove', { stack: main.concat([{ name: 'app', id: 'gauges' }, { name: 'confirm', kind: 'remove', id: 'gauges' }]),
            focus: 0 }],
        ['confirm-remove-tools', { stack: main.concat([{ name: 'app', id: 'gauges' }, { name: 'confirm', kind: 'remove', id: 'gauges' }]),
            focus: 0 }, { components: st.components.map((c) => (c.id === 'gauges' ? Object.assign({}, c, { requiredAlone: ['display-bridge', 'mgu-renderd', 'mgu-uplink', 'mgu-render'] }) : c)) }],
        ['app-remove-refused', { stack: main.concat([{ name: 'app', id: 'mgu-uplink' }]),
            actionNote: { id: 'mgu-uplink', op: 'uninstall', error: 'Vehicle control needs mgu-uplink', by: 'vehicle_control' } }],
        ['tool-undo', { tab: 'installed', stack: main.concat([{ name: 'app', id: 'mgu-uplink' }]) }],
        ['confirm-undo', { tab: 'installed', stack: main.concat([{ name: 'app', id: 'mgu-uplink' }, { name: 'confirm', kind: 'undo', id: 'mgu-uplink' }]),
            focus: 0 }],
        ['installed', { tab: 'installed', stack: main }],
        // nothing installing, a restart pending: Restart now on Store and Installed (with a tool that does not work)
        ['store-restart', { tab: 'store', stack: main }, idleSt(st)],
        // the deploy tool's safe mode, nothing installing, a restart pending: Leave safe mode in Restart now's place
        ['store-safe-mode', { tab: 'store', stack: main, focus: 4 }, Object.assign(idleSt(st), { safeMode: { at: '2026-11-09T10:00:00Z', reason: '4 starts' } })],
        ['installed-restart', { tab: 'installed', stack: main }, failedSt(idleSt(st), 'mgu-uplink', { repair: 'installed under firmware 23-07' })],
        ['sources', { tab: 'sources', stack: main }],
        ['network', { tab: 'settings', stack: main.concat([{ name: 'network' }]) }],
        ['system', { tab: 'settings', stack: main.concat([{ name: 'system' }]) }],
        ['settings', { tab: 'settings', stack: main }],
        ['store-low', { tab: 'store', stack: main }, low],
        ['store-system-low', { tab: 'store', stack: main }, storage],
        ['settings-system-low', { tab: 'settings', stack: main }, storage],
        ['app-system-low', { stack: main.concat([{ name: 'app', id: 'robertn_store' }]) },
            failedSt(st, 'robertn_store', { status: 'update', installed: '0.9.56', version: '0.9.62', size: 4233860,
                error: 'install failed: System partition (/): 9 MiB and 124555 inodes available, ' +
                    '10 MiB and 65 inodes required including reserve; the previous version was kept' })],
        ['settings-low', { tab: 'settings', stack: main }, low],
        // every row of the right column: storage, statistics, Save logs saved, Restart head unit
        ['settings-logs-saved', { tab: 'settings', stack: main }, Object.assign({}, low, { stats: { on: true },
            savedLogs: [{ name: 'mgu-logs-0007-20261217T081500Z.txt.gz', size: 412345 }],
            logsSave: { status: 'saved', name: 'mgu-logs-0007-20261217T081500Z.txt.gz' } })],
        ['settings-logs-failed', { tab: 'settings', stack: main }, { logsSave: { status: 'error', error: 'no space left on device' } }],
        ['storage', { tab: 'settings', stack: main.concat([{ name: 'storage' }]) }, storage],
        ['confirm-restart', { tab: 'settings', stack: main.concat([{ name: 'confirm', kind: 'restart' }]), focus: 0 }, idleSt(st)],
        ['source', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'idrive7-apps' }]) }],
        ['source-install-app', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'car-apps' }]) }],
        ['sources-named', { tab: 'sources', stack: main }, namedSt(st)],
        ['source-named', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'shop' }]) }, namedSt(st)],
        ['source-refused', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'shop' }]),
            note: 'Edit source failed: Remove its licence codes before changing its server' }, namedSt(st)],
        ['edit', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'idrive7-apps' }, { name: 'edit', id: 'idrive7-apps' }]) }, namedSt(st)],
        ['edit-refused', { tab: 'sources', stack: main.concat([{ name: 'source', id: 'shop' }, { name: 'edit', id: 'shop' }]),
            note: 'Edit source failed: Remove its licence codes before changing its server' }, namedSt(st)],
        ['accounts', { tab: 'settings', stack: main.concat([{ name: 'accounts' }]) }],
        ['confirm-account', { tab: 'settings', stack: main.concat([{ name: 'accounts' },
            { name: 'confirm', kind: 'account-remove', id: '3f9a01c2' }]), focus: 1 }],
        ['login', { tab: 'settings', stack: main.concat([{ name: 'accounts' }, { name: 'login' }]) }, signing],
        ['phone', { tab: 'settings', stack: main.concat([{ name: 'phone' }]),
            webText: 'http://172.16.222.97:8470/#t=6f1c0e3d9a2b4c5d8e7f6a5b4c3d2e1f\n' }, webOn],
        ['accounts-token-refused', { tab: 'settings', stack: main.concat([{ name: 'accounts' }]),
            accountsNote: { text: 'Add token failed: GitHub does not accept this token', error: true } }],
        ['pick', { tab: 'sources', stack: main.concat([{ name: 'pick' }]), pick: { repo: 'cauliflowermossgrape/idrive7-apps',
            probe: { status: 'ok', releases: true, tags: false, defaultBranch: 'develop', branches: ['main', 'develop', 'feature/gauges', 'redline'] } } }],
        ['branches', { tab: 'sources', stack: main.concat([{ name: 'pick' }, { name: 'branches' }]), pick: { repo: 'cauliflowermossgrape/idrive7-apps',
            probe: { status: 'ok', defaultBranch: 'develop', branches: ['main', 'develop', 'feature/gauges', 'redline'] } } }],
        ['pick-private', { tab: 'sources', stack: main.concat([{ name: 'pick' }]), pick: { repo: 'someone/private-apps',
            probe: { status: 'auth-needed' } } }],
        ['pick-offline', { tab: 'sources', stack: main.concat([{ name: 'pick' }]), pick: { repo: 'someone/apps', probe: { status: 'offline' } } }],
        // the drawn keyboard's pages: URL keys; a token; word keys and their symbols page
        ['type', { tab: 'sources', stack: main.concat([{ name: 'type', title: 'Add source', text: 'robertnisipeanu/mgu-store' }]) }],
        ['type-token', { tab: 'settings', stack: main.concat([{ name: 'accounts' }, { name: 'type', title: 'GitHub token', text: 'ghp_1a2b3c4d',
            secret: true, shift: true }]) }],
        ['type-text', { tab: 'settings', stack: main.concat([{ name: 'type', title: 'Password', text: 'Wi', layout: 'text', symbols: true,
            go: 'Connect' }]) }],
        ['type-symbols', { tab: 'settings', stack: main.concat([{ name: 'type', title: 'Password', text: 'Wi-\\"`', layout: 'text', symbols: true,
            sym: true, go: 'Connect' }]) }],
        // Wi-Fi (the uplink's): its networks, off, a join that failed, paused for wireless Android Auto (and in Settings for
        // CarPlay); a password; Forget; the preferred connection (Settings' row)
        ['wifi', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) }],
        ['wifi-off', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) },
            wifiSt(st, { enabled: false, link: 'off', ssid: '', ip: '', signal: null, networks: [] })],
        ['wifi-failed', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) },
            wifiSt(st, { link: 'idle', ssid: '', ip: '', signal: null, error: 'could not join "FRITZ!Box 7590 XY" (wrong password, or out of range)',
                networks: st.uplink.wifi.networks.map((n) => Object.assign({}, n, { current: false })) })],
        ['wifi-paused', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) },
            wifiSt(st, { link: 'idle', ssid: '', ip: '', signal: null, paused: 'android-auto',
                networks: st.uplink.wifi.networks.map((n) => Object.assign({}, n, { current: false })) })],
        // networks named in letters other than the display language's
        ['wifi-names', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) },
            wifiSt(st, { networks: [st.uplink.wifi.networks[0],
                { ssid: 'Кафе Šťastie', signal: -62, secure: true, saved: false, current: false },
                { ssid: 'Kaviareň Šťastie', signal: -58, secure: true, saved: false, current: false },
                { ssid: 'Кафе Wi-Fi', signal: -70, secure: false, saved: false, current: false },
                { ssid: 'Καφέ Wi-Fi', signal: -81, secure: false, saved: false, current: false }] })],
        ['settings-wifi-band', { tab: 'settings', stack: main }, wifiSt(st, { freq: 5745 })],
        ['wifi-band', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) }, wifiSt(st, { freq: 2437 })],
        ['wifi-5ghz-only', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) }, wifiSt(st, { fiveOnly: true, freq: 5745 })],
        ['wifi-5ghz-only-ap', { tab: 'settings', stack: main.concat([{ name: 'wifi' }]) },
            wifiSt(st, { fiveOnly: true, freq: 5180, ssid: 'FRITZ!Box 7590 XY', networks: [] })],
        ['settings-wifi-paused', { tab: 'settings', stack: main }, wifiSt(st, { link: 'idle', ssid: '', ip: '', signal: null, paused: 'carplay' })],
        ['wifi-password', { tab: 'settings', stack: main.concat([{ name: 'wifi' }, { name: 'type', title: 'FRITZ!Box 7590 XY', text: 'sec',
            label: 'Password', layout: 'text', symbols: true, go: 'Connect', min: 8, max: 63, secret: 'password' }]) }],
        ['confirm-wifi-forget', { tab: 'settings', stack: main.concat([{ name: 'wifi' }, { name: 'confirm', kind: 'wifi-forget', ssid: 'Home' }]),
            focus: 0 }],
        ['settings-dns', { tab: 'settings', stack: main.concat([{ name: 'network' }]) }, { uplink: Object.assign({}, st.uplink, { dns: 'network' }) }],
        ['dns', { tab: 'settings', stack: main.concat([{ name: 'dns' }]) }, { uplink: Object.assign({}, st.uplink, { dns: 'network' }) }],
        ['dns-error', { tab: 'settings', stack: main.concat([{ name: 'dns' }]), dnsNote: 'Cannot connect to GitHub' },
            { uplink: Object.assign({}, st.uplink, { dns: '192.168.10.1' }) }],
        ['prefer', { tab: 'settings', stack: main.concat([{ name: 'prefer' }]) }],
        // the proxy: off, on, failing; its address typed
        ['proxy', { tab: 'settings', stack: main.concat([{ name: 'proxy' }]) }],
        ['proxy-on', { tab: 'settings', stack: main.concat([{ name: 'proxy' }]) }, proxySt({ on: true, kind: 'socks5', address: '192.168.8.1:7891' })],
        ['proxy-error', { tab: 'settings', stack: main.concat([{ name: 'proxy' }]) },
            proxySt({ on: true, kind: 'http', address: '192.168.8.1:7890', error: 'proxy 192.168.8.1:7890: connection refused (5 tries)' })],
        ['settings-proxy-on', { tab: 'settings', stack: main.concat([{ name: 'network' }]) }, proxySt({ on: true, kind: 'socks5', address: '192.168.8.1:7891' })],
        ['type-proxy', { tab: 'settings', stack: main.concat([{ name: 'proxy' }, { name: 'type', title: 'Proxy', label: 'Address',
            text: 'socks5://192.168.8.1:7891', layout: 'text', symbols: true, max: 300 }]) }],
        ['offline', { tab: 'store', stack: main, connected: false, st: null, secret: false }],
        // an error of about 200 characters: on a component's page, a source's page
        ['app-failed', { stack: main.concat([{ name: 'app', id: 'vehicle_control' }]) }, failedSt(st, 'vehicle_control', { error: LONG_ERROR })],
        ['source-failed', { tab: 'settings', stack: main.concat([{ name: 'source', id: 'car-apps' }]) }, sourceFailed(st)],
        // offers: Not owned and Pending on Store, an offer's page (its buyUrl's QR code and Enter licence code; a status alone; a long
        // status with a buyUrl, which shows the status alone), an https source's codes, a code's Remove
        ['store-offers', { tab: 'store', filter: 'app', stack: main }, offersSt(st)],
        ['offer', { stack: main.concat([{ name: 'offer', source: 'shop', id: 'radar' }]) }, offersSt(st)],
        ['offer-status', { stack: main.concat([{ name: 'offer', source: 'shop', id: 'lap_timer' }]) }, offersSt(st)],
        ['offer-long-status', { stack: main.concat([{ name: 'offer', source: 'shop', id: 'night_view' }]) }, offersSt(st)],
        ['source-codes', { tab: 'settings', stack: main.concat([{ name: 'source', id: 'shop' }]) }, offersSt(st)],
        ['confirm-code', { tab: 'settings', stack: main.concat([{ name: 'source', id: 'shop' },
            { name: 'confirm', kind: 'code-remove', source: 'shop', id: 'c2' }]), focus: 0 }, offersSt(st)]
    ];
}

/* State overrides: an https source with two codes (one it takes, one it
 * refuses) and its offers. */
function offersSt(st) {
    return {
        sources: st.sources.concat([{ id: 'shop', type: 'https', label: 'https://apps.example.com/catalog.json', builtin: false, usb: false,
            channel: null, status: 'ok', error: null, auth: null, checkedAt: 1, components: 1,
            codes: [{ id: 'c1', last4: '9TDA', ok: true, status: 'Radar' }, { id: 'c2', last4: '0000', ok: false, status: 'Unknown code' }] }]),
        offers: [
            { id: 'radar', kind: 'app', title: 'Radar', description: 'Speed camera and traffic alerts on the map and the cluster.',
                texts: null, author: 'Example Apps', icon: null, mguHmi: ['ID7'], compat: 'yes', buyUrl: 'https://example.com/buy/radar',
                status: null, source: 'shop', from: 'https://apps.example.com/catalog.json' },
            { id: 'lap_timer', kind: 'app', title: 'Lap timer', description: 'Lap and sector times from the car\'s own sensors.',
                texts: null, author: 'Example Apps', icon: null, mguHmi: ['ID7', 'ID8'], compat: 'yes', buyUrl: null,
                status: 'Preparing build', source: 'shop', from: 'https://apps.example.com/catalog.json' },
            { id: 'night_view', kind: 'app', title: 'Night view', description: 'The front camera\'s picture, brightened, on the cluster.',
                texts: null, author: 'Example Apps', icon: null, mguHmi: ['ID7'], compat: 'yes', buyUrl: 'https://example.com/buy/night_view',
                status: 'Your licence is being prepared for this car. This page shows the app once it is ready to install.',
                source: 'shop', from: 'https://apps.example.com/catalog.json' }]
    };
}

/* State overrides: an updater that edits sources, its https source named. */
function namedSt(st) {
    return { sources: offersSt(st).sources.map((s) => Object.assign({ name: s.id === 'shop' ? 'Example shop' : null }, s)) };
}

/* State overrides: nothing installing or waiting. */
function idleSt(st) {
    return { busy: null, components: st.components.map((c) => Object.assign({}, c, { queued: false, cancellable: false })) };
}

/* State overrides: nothing installing, component id with o over it. */
function failedSt(st, id, o) {
    return { busy: null, components: st.components.map((c) => (c.id === id ? Object.assign({}, c, o) : c)) };
}

/* State overrides: IterioDev/car-apps could not be read, and the check failed on it. */
function sourceFailed(st) {
    return { catalog: Object.assign({}, st.catalog, { error: `IterioDev/car-apps: ${LONG_ERROR}` }),
        sources: st.sources.map((s) => (s.id === 'car-apps' ? Object.assign({}, s, { status: 'error', error: LONG_ERROR }) : s)) };
}

/* State overrides: the proxy setting p. */
function proxySt(p) {
    return { proxy: Object.assign({ on: false, kind: null, address: null, auth: false, error: null }, p) };
}

/* State overrides: the uplink's Wi-Fi with w over it. */
function wifiSt(st, w) {
    return { uplink: Object.assign({}, st.uplink, { wifi: Object.assign({}, st.uplink.wifi, w) }) };
}

function model(over, stOver) {
    const st = stOver && stOver.type ? stOver : Object.assign(state(), stOver);
    return Object.assign({ st, connected: true, secret: true,
        version: '0.7.0', stack: [{ name: 'main' }], tab: 'store', filter: 'all', focus: -1, scroll: {}, note: '',
        login: { waiting: false, refusal: null }, webText: '', accountsNote: { text: '', error: false } }, over);
}

function capture(m, p, focus = m.focus) {
    const { Recorder } = require('../src/kit_record.js');
    const { frame } = require('../src/store_frame.js');
    const texts = [];
    const draw = Recorder.prototype.text;
    Recorder.prototype.text = function (str, ...rest) {
        texts.push(String(str));
        return draw.call(this, str, ...rest);
    };
    try {
        return { frame: frame(m, { textScale: p.scale, focus, scroll: {}, layout: p.layout }), texts };
    } finally {
        Recorder.prototype.text = draw;
    }
}

module.exports = { state, screens, model, capture, LONG_ERROR };
