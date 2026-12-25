/**
 * store - the Store: the apps and head-unit tools of every source, each
 * with its state, the progress of the running install, the sources, and
 * the phone page.
 *
 * Two sets of screens show the same: the ones mgu-render draws
 * (src/store_drawn.js, src/store_frame.js, src/store_ui.js), while it runs and speaks
 * mgu-render/1, and the HMI's own widgets otherwise (below), which take
 * over whenever the renderer goes away (while the Store installs or
 * updates it) and hand back when it is there again. The tile opens the
 * entry state of the screens in use: mapEntryState follows the renderer.
 *
 * The app holds no install logic. mgu-updater (native/mgu-updater), the
 * root daemon, reads the sources' catalogs, downloads and installs; this app
 * shows the state it streams over its socket and sends it requests: "check"
 * (Check for updates), "install <id>" (a row whose component is not
 * installed, has an update, or failed), and the privileged ones, which carry
 * the secret the updater leaves in this app's data folder: "reboot" (Restart
 * head unit, once confirmed), "uninstall" (a removable installed
 * component, once confirmed), "source-add", "source-probe", "source-edit" (a source's name, address or channel), "source-remove", "token-add",
 * "token-remove" (an account, once confirmed), "login-start" / "login-cancel" (GitHub
 * sign-in, which adds an account), "web" (Phone access on or off), and the
 * ones the updater relays to mgu-uplink: "wifi-enable", "wifi-5ghz" (Allow 5 GHz), "wifi-scan",
 * "wifi-connect" (with the password typed for a secured network not saved
 * yet), "wifi-forget" (once confirmed), "uplink-prefer" (the preferred
 * connection) and "usb-phone" (Phone over USB). Wi-Fi and Preferred connection are there
 * while the uplink reports its Wi-Fi (state.uplink.wifi): the networks, Allow 5 GHz, Use
 * Wi-Fi and Scan; the group tried first and Phone over USB. On the drawn screens they are
 * in Settings, with Forget for a saved network; the widget screens have them on the start
 * screen, enough to get the head unit online without the renderer.
 *
 * The start screen has the status line, Leave safe mode while the deploy
 * tool's safe mode keeps our tools off ("safe-mode-off"), Check for updates, the progress of
 * the running install, the rows Apps and Head-unit tools, which open their
 * lists, Wi-Fi and Preferred connection, Sources and Phone access (each shown
 * when the updater reports it),
 * and Restart head unit, which opens its confirm step (Cancel, Restart). A
 * list is one component with a row per catalog component of that kind:
 *
 *   DOOM                        Update 1.0.1      (installed 1.0.0)
 *   Vehicle control             Installed 1.0.0
 *   Extended dashboard          42%               (downloading)
 *
 * Sources has a status line (a source typed wrong, the updater's refusal to
 * add or remove one), lists each source with its status or the account that
 * reads it and opens its page (Channel, Account, Components, Remove). Add
 * source opens the HMI's speller (src/speller.js; on iDrive 8's drawn
 * screens the drawn keyboard's page, _type) for owner/repo, a
 * github.com address of a repo (.../tree/<branch>: that branch) or another
 * https address (a catalog), and adds it. A repo without a branch is first
 * asked about ("source-probe"). Its page lists its channels (Releases, Tags, Branch)
 * with branch names under Branch,
 * or, while no account reaches it, Sign in with GitHub and Add token. A USB
 * stick's sources the updater lists by itself. Accounts has a status line (a token being checked, added
 * or refused), lists the updater's tokens, each with the sources it reads; a
 * press opens its Remove confirm step. Sign in with GitHub adds one, and so
 * does Add token, which takes a token typed in the speller. The updater picks
 * the account for each source itself. Phone access is linked from Sources
 * too.
 *
 * Offers (apps a source lists without a download) are listed with the apps
 * and tools as Not owned, or Pending while they have a status; an offer's
 * page shows the QR code of its buyUrl (Scan to buy) and Enter licence
 * code, which takes a code in the speller and sends it to the offer's
 * source ("code-add"); an offer with a status shows only that status. An https source's page lists its
 * codes (the last 4 characters and the source's answer), each removed
 * after a confirm step ("code-remove"), and Add licence code.
 *
 * An app install runs in place, or else restarts MainApp's app processes,
 * this one included; the updater carries on, and the Store shows the result
 * when opened again.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const someipBuilders = require('oap-sdk/src/someip/someipBuilders');
const { UpdaterClient } = require('./client.js');
const i18n = require('./i18n.js');
const { qrPng } = require('./qr.js');
const { Drawn, DEPTHS } = require('./store_drawn.js');
const { typeKey, wifiOf, dnsOf, dnsLabel, dnsView, proxyOf, statsOf, restartShown, canRestart, offerTag, wifiLine, wifiNets, netLine, bandNote, scanningOf,
    GROUPS, groupLabel, groupInUse, preferStatus } = require('./store_ui.js');
const { PHASE, percent, rowState, rowAction, groupState, statusLine, sourceLabel, sourceState,
    sourcesState, sourceActions, sourceChannel, sourceAccount, tokenLabel, tokenState, tokenSources, accountsState,
    loginStatus, loginCode, phoneState, phoneAddress, parseSource, pickOptions, probeStatus, neededBy, sourcesMessage, tokenMessage,
    removable, requiredAlone, undoable, withSources, listed, localized, proxyUrlError, setClusterTime,
    offersOf, offerFor, codeLabel, codeState, codeMessage, actionRefusal } = require('./store_view.js');

const logger = logging.getSDKLogger();
const tr = i18n.t;

const SOCKET = '/dev/shm/mgu-updater/updater.sock';
// the id the updater knows the Store by (updater.conf store_app)
const APP_ID = 'robertn_store';
/* The updater writes the privileged secret, and while the phone page is on
 * its access URL, into this app's data folder (owner this app's uid, 0400). */
const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const SECRET_FILE = path.join(DATA_DIR, 'updater-secret');
const WEB_URL_FILE = path.join(DATA_DIR, 'web-url');
const RECONNECT_MS = 2000;
// how long the last list stays up while an updater at work is away (it restarts when it updates itself)
const UPDATER_AWAY_MS = 20000;
const PRESS_DEDUPE_MS = 400;
const HIDE_SETTLE_MS = 800;
const WEB_URL_POLL_MS = 1000;           // web-url re-read while Phone access is open and on
const ROW_KEY = 2;                      // a press's row in a raw userEvent's parameterMap
const VALUE_KEY = 0;                    // a focus event's value
const QR_PREFIX = 'qr_';
const RENDERER_WAIT_MS = 1500;          // at start, how long the renderer may take to answer
const OPEN_SETTLE_MS = 2000;            // how long a drawn screen's starting values wait for it to show
const ENTRY_TWICE_MS = 3000;            // how long after a tap's open another for the same tile is the same tap
const TOKEN_ADD_MS = 30000;             // how long Add token says "Checking token" without an answer
const FOCUS_BACK_MS = 2000;             // how long a page waits for the HMI to give the focus back from the speller
const PROBE_MS = 30000;                 // how long a repo being added waits for the updater's answer
const CODE_ADD_MS = 60000;              // how long a code being added shows its checking line without an answer
const CODE = /^[A-Za-z0-9-]{4,64}$/;
const OFFER_ROW = 'offer\0';           // a list row that is an offer: OFFER_ROW + source + '\0' + id
const IF_FRONTCCU = 'de.bmw.infotainment.controlelements.FrontCCU';
const IF_KOMBI = 'de.bmw.infotainment.KombiIF';
/* The HMI's context, by the instance of the CID: iDrive 7's HMI offers the first, iDrive 8's the second. */
const HMI_CONTEXTS = [['de.bmw.infotainment.hmi.hmicontext.HMIContext', 'HMI_CID'],
    ['de.bmw.infotainment.hmi.hmicontext2.HMIContext2', '1']];
const UPLINK_OPS = ['uplink-prefer', 'usb-phone', 'wifi-enable', 'wifi-5ghz', 'wifi-scan', 'wifi-connect', 'wifi-forget'];

/* The drawn screens' host states and their proxies (tools/gen_rhmi.js). */
const PROXIES = [50, 48, 12];
const HOST_NAMES = { layer: 'Layer', embed: 'Embed' };
const hostName = (mode, depth) => `ST_OnlineApps_Store${HOST_NAMES[mode]}${depth}`;
const proxyName = (mode, depth, i) => `store${HOST_NAMES[mode]}${depth}P${i}`;
/* The entry state of each set of screens. */
const ROOTS = { widgets: 'ST_OnlineApps_Store', layer: hostName('layer', 1), embed: hostName('embed', 1) };

/* iDrive 8's widgets name their cells differently (LT_Button_MediaEntry_1Row). */
const ID8_CELLS = { Text: 'PrimaryText', Text1stCol: 'PrimaryText', Text2ndCol: 'FrequencyText', TextLeft: 'PrimaryText',
    TextRight: 'FrequencyText' };
const ID8_LABELS = new Set(['storeStatus', 'storeSourcesStatus', 'storeSrcError', 'storeAccountsStatus', 'storeAccountName',
    'storeAccountSources', 'storeLoginCode', 'storeLoginUrl', 'storeLoginStatus', 'storeRemoveName', 'storeRemoveTools', 'storePhoneUrl',
    'storePhoneError', 'storeSrcAppLabel', 'storeSrcAppUrl', 'storePickStatus', 'storeSrcCodeNote', 'storeCodeName', 'storeOfferNote', 'storeOfferDesc',
    'storeWifiStatus', 'storeWifiNote', 'storePreferStatus']);

/* tools/gen_rhmi.js */
const S = {
    main: 'ST_OnlineApps_Store',
    restart: 'ST_OnlineApps_StoreRestart',
    sources: 'ST_OnlineApps_StoreSources',
    source: 'ST_OnlineApps_StoreSource',
    pick: 'ST_OnlineApps_StoreSourcePick',
    accounts: 'ST_OnlineApps_StoreAccounts',
    accountRemove: 'ST_OnlineApps_StoreAccountRemove',
    login: 'ST_OnlineApps_StoreLogin',
    sourceRemove: 'ST_OnlineApps_StoreSourceRemove',
    remove: 'ST_OnlineApps_StoreRemove',
    phone: 'ST_OnlineApps_StorePhone',
    offer: 'ST_OnlineApps_StoreOffer',
    codeRemove: 'ST_OnlineApps_StoreCodeRemove',
    wifi: 'ST_OnlineApps_StoreWifi',
    dns: 'ST_OnlineApps_StoreDNS',
    prefer: 'ST_OnlineApps_StorePrefer'
};
const LISTS = {
    app: { state: 'ST_OnlineApps_StoreApps', nav: 'storeNavApps', list: 'storeAppList', label: 'Apps' },
    tool: { state: 'ST_OnlineApps_StoreTools', nav: 'storeNavTools', list: 'storeToolList', label: 'Head-unit tools' }
};
const KINDS = Object.keys(LISTS);
const C = { status: 'storeStatus', safeModeOff: 'storeSafeModeOff', check: 'storeCheck', progress: 'storeProgress', restart: 'storeRestart',
    navSources: 'storeNavSources', navPhone: 'storeNavPhone',
    restartCancel: 'storeRestartCancel', restartConfirm: 'storeRestartConfirm',
    sourcesStatus: 'storeSourcesStatus', sourceList: 'storeSourceList', sourceAdd: 'storeSourceAdd',
    sourcePhone: 'storeSourcePhone', sourceAccounts: 'storeSourceAccounts',
    srcStatus: 'storeSrcStatus', srcChannel: 'storeSrcChannel', srcAccount: 'storeSrcAccount', srcComponents: 'storeSrcComponents',
    srcError: 'storeSrcError', srcRemove: 'storeSrcRemove',
    pickStatus: 'storePickStatus', pickList: 'storePickList', pickSignIn: 'storePickSignIn', pickAddToken: 'storePickAddToken',
    pickRetry: 'storePickRetry',
    accountsStatus: 'storeAccountsStatus', accountList: 'storeAccountList', accountSignIn: 'storeAccountSignIn',
    accountAddToken: 'storeAccountAddToken', accountName: 'storeAccountName',
    accountSources: 'storeAccountSources', accountRemoveCancel: 'storeAccountRemoveCancel', accountRemoveConfirm: 'storeAccountRemoveConfirm',
    loginQr: 'storeLoginQr', loginCode: 'storeLoginCode', loginUrl: 'storeLoginUrl',
    loginStatus: 'storeLoginStatus', loginCancel: 'storeLoginCancel',
    srcRemoveCancel: 'storeSrcRemoveCancel', srcRemoveConfirm: 'storeSrcRemoveConfirm',
    removeName: 'storeRemoveName', removeTools: 'storeRemoveTools', removeCancel: 'storeRemoveCancel', removeConfirm: 'storeRemoveConfirm',
    removeAll: 'storeRemoveAll',
    srcAppLabel: 'storeSrcAppLabel', srcAppQr: 'storeSrcAppQr', srcAppUrl: 'storeSrcAppUrl',
    phoneToggle: 'storePhoneToggle', phoneQr: 'storePhoneQr', phoneUrl: 'storePhoneUrl',
    phoneError: 'storePhoneError',
    srcCodeList: 'storeSrcCodeList', srcCodeNote: 'storeSrcCodeNote', srcAddCode: 'storeSrcAddCode',
    codeName: 'storeCodeName', codeRemoveCancel: 'storeCodeRemoveCancel', codeRemoveConfirm: 'storeCodeRemoveConfirm',
    offerName: 'storeOfferName', offerCode: 'storeOfferCode', offerNote: 'storeOfferNote',
    offerQr: 'storeOfferQr', offerQrLabel: 'storeOfferQrLabel', offerDesc: 'storeOfferDesc',
    navDNS: 'storeNavDNS', dnsStatus: 'storeDNSStatus', dnsList: 'storeDNSList',
    navWifi: 'storeNavWifi', navPrefer: 'storeNavPrefer', wifiStatus: 'storeWifiStatus', wifiNote: 'storeWifiNote',
    wifiPower: 'storeWifiPower', wifi5: 'storeWifi5', wifiScan: 'storeWifiScan', wifiList: 'storeWifiList',
    preferStatus: 'storePreferStatus', preferList: 'storePreferList', preferUsbPhone: 'storePreferUsbPhone' };
/* RHMI event values arrive as booleans, or as 1/0 on some HMIs. */
function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

const isPage = (name) => (p) => p.name === name;
const isPickPage = (p) => p.name === 'pick' || p.name === 'branches';
const isConfirm = (kind) => (p) => p.name === 'confirm' && p.kind === kind;

function readFile(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (e) {
        return '';
    }
}

const SECRET_TTL_MS = 5000;
let secretCache = null;

function dropSecret() {
    secretCache = null;
}

function readSecret(fresh) {
    const now = Date.now();
    if (!fresh && secretCache && now - secretCache.at < SECRET_TTL_MS) {
        return secretCache.value;
    }
    let st;
    try {
        st = fs.statSync(SECRET_FILE);
    } catch (e) {
        secretCache = { value: null, at: now, mtime: 0, size: 0, ino: 0 };
        return null;
    }
    const mtime = st.mtimeMs !== undefined ? st.mtimeMs : st.mtime.getTime();
    if (secretCache && secretCache.value !== null && secretCache.mtime === mtime && secretCache.size === st.size && secretCache.ino === st.ino) {
        secretCache.at = now;
        return secretCache.value;
    }
    const value = readFile(SECRET_FILE).trim() || null;
    secretCache = { value, at: now, mtime, size: st.size, ino: st.ino };
    return value;
}

/* Why a privileged request was not sent: the updater's secret is here but
 * the updater did not take the request, or there is no secret. */
function notSentWhy() {
    return readSecret() ? 'updater not running' : 'no updater secret';
}

/* The HMI reads pictures as another user: QR codes live in a world-readable
 * folder in RAM. */
function qrDir() {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'x';
    return path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), `robertn_store_qr_${uid}`);
}

function removeStaleQr() {
    const dir = qrDir();
    try {
        fs.readdirSync(dir).filter((n) => n.indexOf(QR_PREFIX) === 0)
            .forEach((n) => { try { fs.unlinkSync(path.join(dir, n)); } catch (e) { /* not ours */ } });
    } catch (e) {
        /* no folder yet */
    }
}

/* Finds the description's components by name. The SDK's getByName scans
 * every component with a lodash matcher, about 20 ms a lookup on the head
 * unit at start; one pass names them all and getById takes the id. */
function byNameLookup(rhmi) {
    const comps = rhmi.components;
    if (!comps || typeof comps !== 'object' || typeof rhmi.getById !== 'function') {
        return (name) => rhmi.getByName(name);
    }
    const ids = new Map();
    Object.keys(comps).forEach((id) => {
        const d = comps[id] && comps[id].uiDescription;
        if (d && d.name && !ids.has(d.name)) {
            ids.set(d.name, id);
        }
    });
    return (name) => (ids.has(name) && rhmi.getById(ids.get(name))) || rhmi.getByName(name);
}

/* Each component's state, by name, from the states' descriptions (the
 * SDK keeps a state's components by id); null when a state's or a
 * component's is missing. */
function statesOf(states, comps) {
    const byId = new Map();
    for (const [name, state] of states) {
        const d = state && state._uiDescription;
        if (!d || !d.components || typeof d.components !== 'object') {
            return null;
        }
        Object.keys(d.components).forEach((id) => byId.set(String(id), name));
    }
    const of = {};
    for (const name of Object.keys(comps)) {
        let id = null;
        try {
            id = comps[name] ? String(comps[name].getId()) : null;
        } catch (e) {
            id = null;
        }
        if (comps[name] && (id === null || !byId.has(id))) {
            return null;
        }
        of[name] = byId.get(id);
    }
    return of;
}

class Store extends OnlineApp {
    constructor() {
        super();
        this._state = null;
        this._states = {};
        this._visibleStates = new Set();
        this._hideTimer = null;
        this._webUrlTimer = null;
        this._visible = false;
        this._sawForeground = false;
        this._shutdownPromise = null;
        this._components = {};
        this._actionById = {};
        this._focusById = {};
        this._lastPress = {};
        this._written = {};
        this._stateNames = [];          // every state the Store binds, hosts included
        /* The uiDescription's starting values, sent per state as it first
         * opens: the states whose values are in, the ones sent (name ->
         * promise), and each component's state (null: the SDK does not say,
         * and every state's go at once). */
        this._valuesIn = new Set();
        this._valuesSent = {};
        this._stateOf = null;
        this._showing = {};             // state name -> what waits for it to show (_shown)
        this._startValuesSent = false;  // the start has sent its first screen's starting values
        this._rows = { app: [], tool: [], source: [], token: [], pick: [], code: [], wifi: [], prefer: [], dns: [] };
        this._sizing = {};              // lists whose row count is being set
        this._sourceId = null;          // the source whose page is open
        this._removingSource = null;    // the source this Store asked the updater to remove
        this._removalRefused = false;
        this._focusedPage = null;       // the page the HMI last gave its focus: a widget state, or 'drawn:<page>'
        this._removeId = null;          // the component the Remove confirm step names
        this._tokenId = null;           // the account the Remove account confirm step names
        /* The sign-in this app started: waiting until the updater reports it
         * pending, or the updater's refusal. */
        this._login = { waiting: false, refusal: null };
        this._lastOp = null;            // the last request sent, which a reply without its op answers
        this._spellSeq = 0;             // only the latest speller's text counts
        this._sourcesNote = '';         // the Sources page's status line
        this._accountsNote = { text: '', error: false };   // the Accounts page's status line
        this._tokenAdding = null;       // a token-add sent: { before (the token ids then), timer }
        /* The GitHub repo being added: { repo, probe (the updater's answer,
         * null while it looks), tokens (the token ids it was asked with),
         * back (the HMI has given the focus back from the speller), timer,
         * answerTimer, open (its page was opened), shown (its page was seen),
         * goneTimer, tokenNote (Add token was pressed on its page: Add
         * token's status shows there until the next answer) }. */
        this._pick = null;
        this._spelling = false;         // the HMI's speller is up
        this._spellerSeq = 0;           // the _spell whose HMI speller is up
        this._typing = null;            // the drawn keyboard's page up: { page, resolve, under (the page it took the place of) }
        this._uplinkNote = null;        // { text, wifi: true for a refused Wi-Fi request }
        this._wifiLink = null;          // the last link reported, across gaps while the uplink restarts
        this._proxyNote = null;         // why the last proxy change was refused
        this._logsNote = null;          // why the last Save logs was refused
        this._actionNote = null;        // why the last Remove or Undo update failed: { id, op ('uninstall', 'rollback'), error, by }
        this._restartNote = null;       // why the last Restart head unit failed
        this._offer = null;             // the offer whose widget page is open: { source, id }
        this._codeId = null;            // the code the Remove licence code confirm step names (of _sourceId)
        this._codeNote = null;          // the last code's progress or refusal: { source, text, error }
        this._codeAdding = null;        // a code-add sent: { source, before (the code ids then), timer }
        this._codeRemoving = null;      // the source of the last code-remove sent
        this._qr = { login: { key: null, file: null, chain: Promise.resolve() },
            phone: { key: null, file: null, chain: Promise.resolve() }, app: { key: null, file: null, chain: Promise.resolve() },
            offer: { key: null, file: null, chain: Promise.resolve() } };
        this._hmi = 'ID7';
        this._ui = 'widgets';           // the screens in use: widgets, layer or embed
        this._entryUuid = null;         // the tile's entry point, once registered
        this._entryOpen = null;         // the last tap's open: { uuid, at, done }
        this._entryMapping = null;      // the tile's remap to other screens while it is under way
        this._hostModes = [];
        this._hosts = [];                // the drawn screens' host states: { name, mode, depth }
        this._drawn = new Drawn({
            log: logger,
            model: () => this._drawnModel(),
            act: (act) => this._act(act),
            set: (name, text) => this._set(name, 'Text', text, 'Text'),
            show: (name, on) => this._show(name, on),
            openState: (name) => this._openState(name),
            closeState: (name) => this._closeState(name),
            hostName,
            proxyName,
            proxies: PROXIES,
            modes: this._hostModes
        });
        this._drawn.on('mode', (mode) => this._useUi(mode || 'widgets'));
        this._drawn.on('page-focus', (page) => {
            // The HMI accepts the picker's close only after the branch page has given back focus.
            if (page.name === 'pick' && (!this._pick || this._pick.selected)) {
                this._endPick();
                this._drawn.pop();
                return;
            }
            this._focusedPage = `drawn:${page.name}`;
            this._render();
        });
        this._st = null;
        this._stRaw = null;
        this._connected = false;
        this._helloLanguage = null;     // the language the last hello named
        this._client = new UpdaterClient(SOCKET, { reconnectMs: RECONNECT_MS });
        this._awayTimer = null;
        this._client.on('connect', () => this._hello());
        this._client.on('state', (st) => {
            const reconnecting = !this._connected || this._awayTimer;
            if (reconnecting) {
                dropSecret();
            }
            if (i18n.language() !== this._helloLanguage) {
                this._hello();
            }
            clearTimeout(this._awayTimer);
            this._awayTimer = null;
            this._connected = true;
            // the updater's own word on restarting replaces the Store's, and once it is back "updater not running" is past
            if (reconnecting || st.rebooting || st.rebootError) {
                this._restartNote = null;
            }
            if (reconnecting || st !== this._stRaw) {
                const link = st.uplink && st.uplink.wifi && st.uplink.wifi.link;
                if (link) {
                    if (this._uplinkNote && this._uplinkNote.wifi && this._wifiLink && link !== this._wifiLink) {
                        this._uplinkNote = null;
                    }
                    this._wifiLink = link;
                }
                this._stRaw = st;
                this._st = localized(st);
                this._drawn.setSources(st.sources);
            }
            this._tokenAdded(st);
            this._codeAdded(st);
            this._reprobe();
            this._render();
        });
        this._client.on('probe', (answer) => this._probed(answer));
        // a download's progress, between states
        this._client.on('progress', (p) => {
            const busy = this._stRaw && this._stRaw.busy;
            if (!busy || !p.busy || p.busy.id !== busy.id) {
                return;
            }
            this._stRaw = Object.assign({}, this._stRaw, { busy: p.busy });
            this._st = Object.assign({}, this._st, { busy: p.busy });
            this._render();
        });
        this._client.on('down', () => {
            dropSecret();
            const away = () => {
                this._awayTimer = null;
                this._connected = false;
                this._drawn.setSources([]);
                this._render();
            };
            this._probeFailed('updater not running');
            if (this._awayTimer) {
                return;
            }
            const st = this._connected && this._st;
            if (!st) {
                away();
                return;
            }
            logger.info('updater unreachable; reconnecting');
            // an updater installing or with installs waiting: its list stays up for UPDATER_AWAY_MS
            if (st.busy || st.components.some((c) => c.queued)) {
                this._awayTimer = setTimeout(away, UPDATER_AWAY_MS);
            } else {
                away();
            }
        });
        this._client.on('reply-error', (msg, op) => {
            // an updater before 0.8.7 does not know hello: nothing to do
            if (op === 'hello') {
                return;
            }
            dropSecret();
            // replies come in request order, so one without its op answers the last request
            const forOp = op || this._lastOp;
            this._lastOp = null;
            logger.warn(`updater refused ${forOp}: ${msg}`);
            if (forOp === 'login-start' && this._login.waiting) {
                this._login = { waiting: false, refusal: String(msg) };
                this._render();
            } else if (forOp === 'source-probe' && this._pick && /^unknown op/.test(String(msg))) {
                // an updater before 0.7.0: the repo is added as typed, and the updater picks
                const repo = this._pick.repo;
                this._endPick();
                this._note(null);
                this._sendSource({ type: 'github', repo });
            } else if (forOp === 'source-probe' && this._pick && !this._pick.probe) {
                this._probed({ type: 'probe', repo: this._pick.repo, status: 'refused', error: String(msg) });
            } else if (UPLINK_OPS.indexOf(forOp) >= 0) {
                this._uplinkNote = { text: String(msg), wifi: forOp.startsWith('wifi-') };
                this._render();
            } else if (forOp === 'uninstall') {
                // the component that needs it, by the untranslated title the updater names it with
                const by = (this._stRaw && this._stRaw.components || []).find((c) => c.title === neededBy(msg));
                this._actionNote = { id: this._removeId, op: forOp, error: String(msg), by: by ? by.id : null };
                this._render();
            } else if (forOp === 'rollback') {
                this._actionNote = { id: this._undoId, op: forOp, error: String(msg), by: null };
                this._render();
            } else if (forOp === 'reboot' && !(this._st && this._st.rebootError === msg)) {
                // the refusals rebootError carries go with it; the Store keeps the others
                this._restartNote = String(msg);
                this._render();
            } else if (forOp === 'dns-set' || forOp === 'dns-test') {
                this._dnsNote = msg === 'Enter a valid IPv4 address' ? tr("Enter a valid IPv4 address")
                    : msg === 'Cannot connect to GitHub' ? tr("Cannot connect to GitHub") : tr("Failed, retry");
                this._render();
            } else if (forOp === 'proxy-set') {
                this._proxyNote = String(msg);
                this._render();
            } else if (forOp === 'logs-save') {
                this._logsNote = String(msg);
                this._render();
            } else if (forOp === 'token-add' && this._tokenAdding) {
                this._endTokenAdd({ kind: 'refused', error: String(msg) });
            } else if (forOp === 'code-add' && this._codeAdding) {
                this._endCodeAdd({ kind: 'refused', error: String(msg) });
            } else if (forOp === 'code-remove') {
                this._codeMsg(this._codeRemoving, { kind: 'remove-refused', error: String(msg) });
            } else if (forOp === 'source-add' || forOp === 'source-edit' || forOp === 'source-remove') {
                // a refused removal goes back to Sources, which shows why
                if (forOp === 'source-remove') {
                    this._removalRefused = true;
                }
                this._note({ kind: 'refused', op: forOp, error: String(msg) });
            }
        });

        this.on('initialized', () => {
            this._appInitialized()
                .catch((err) => logger.error(`store init failed: ${err && err.message}`));
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) {
                this._visibleStates.clear();
                this._setVisible(false);
            }
        });
    }

    _appInitialized() {
        logger.info(`store ${this.getAppId()} v${this._version()} starting`);
        this._client.connect();
        if (!this.rhmiApplication) {
            logger.info('no RhmiApplication for this start reason; initializing without a screen');
            return this.initialized();
        }
        const foregroundStart = this._startedForeground();
        // The app manager and the HMI wait 10 s from the tap for an app's
        // screen, so the Store reports initialized as soon as its tile works
        // and then opens its screen once the renderer has answered (the tile
        // follows the renderer, _useUi). The first screen's starting values
        // come before it opens on the widget screens, after it on the drawn
        // ones; the other states' when they first open (_openState).
        return this._setupRhmi()
            .then(() => this._setupLanguage())
            .then(() => this._setupClusterClock())
            .then(() => this._setupController())
            .then(() => this._registerEntryPoints())
            .then(() => {
                if (foregroundStart) {
                    this.registerActive();
                }
                return this.initialized();
            })
            .then(() => this._rendererAnswer())
            .then(() => {
                if (foregroundStart) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
                const lastUuid = this.getLastExecutedEntryPointUuid &&
                    this.getLastExecutedEntryPointUuid();
                const open = () => (lastUuid ? this._onEntryPointExecute(lastUuid, foregroundStart) : undefined);
                const values = () => {
                    this._startValuesSent = true;
                    return this._startingValues([ROOTS[this._ui]]);
                };
                if (!this._drawnUi()) {
                    return values().then(open);
                }
                // the starting values once the screen shows (the open and its fallback, up to OPEN_SETTLE_MS each)
                const settled = new Promise((resolve) => setTimeout(resolve, OPEN_SETTLE_MS));
                return Promise.race([open(), settled]).then(() => this._shown(ROOTS[this._ui])).then(values);
            });
    }

    /* The oap-sdk keeps package.json as _packageJson on iDrive 7 and as
     * packageJson on iDrive 8. */
    _version() {
        const pkg = this._packageJson || this.packageJson;
        return pkg && pkg.version;
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.includes(reason);
    }

    /* The words follow the HMI's display language (src/i18n.js), from the
     * HMI context of this HMI's iDrive, or the other one's when it has
     * none: read at start and on each change; English until then, and
     * without either. */
    _setupLanguage() {
        logger.info(`languages: en ${i18n.codes().join(' ')}`);
        const contexts = this._hmi === 'ID8' ? HMI_CONTEXTS.slice().reverse() : HMI_CONTEXTS;
        const follow = (i) => {
            const [iface, instance] = contexts[i];
            let proxy;
            return someipBuilders.buildTypedProxy(iface, instance)
                .then((p) => { proxy = p; return proxy.init(); })
                .then(() => proxy.waitUntilAvailable())
                .then(() => proxy.currentDisplayLanguage.subscribe((v) => this._displayLanguage(v)))
                .then(() => proxy.currentDisplayLanguage.getValue())
                .then((v) => this._displayLanguage(v))
                .catch((err) => {
                    logger.warn(`display language unavailable from ${iface}: ${err && err.message}`);
                    return i + 1 < contexts.length ? follow(i + 1) : undefined;
                });
        };
        follow(0);
    }

    /* Each connection says first which Store this is (the updater's word
     * that its update started), the language whose catalog texts it shows
     * and that it takes a download's progress on its own; again when the
     * language changes. An updater that knows neither sends every language
     * and the whole state. */
    _hello() {
        this._helloLanguage = i18n.language();
        this._client.send({ op: 'hello', id: APP_ID, version: this._version(), language: this._helloLanguage, progress: true });
    }

    _languageChanged() {
        this._st = localized(this._stRaw);
        if (this._connected && i18n.language() !== this._helloLanguage) {
            this._hello();
        }
    }

    _displayLanguage(value) {
        if (i18n.setHmiLanguage(value)) {
            logger.info(`display language ${value}: ${i18n.language()}`);
            this._languageChanged();
            this._forgetWritten();
            this._render();
        }
    }

    /* Times show as the HMI's clock does, in the head unit's time zone: from
     * the instrument cluster's display time (store_view.js setClusterTime),
     * read at start and on each change; the system's time zone without it. */
    _setupClusterClock() {
        let proxy;
        const show = (v) => {
            if (setClusterTime(v, Date.now())) {
                this._render();
            }
        };
        someipBuilders.buildTypedProxy(IF_KOMBI, '1')
            .then((p) => { proxy = p; return proxy.init(); })
            .then(() => proxy.waitUntilAvailable())
            .then(() => proxy.statusShowTimeDate.subscribe(show))
            .then(() => proxy.statusShowTimeDate.getValue())
            .then(show)
            .catch((err) => logger.warn(`cluster clock unavailable: ${err && err.message}`));
    }

    /* The controller for the drawn screens in embed mode (src/store_drawn.js
     * frontCcu). Without it they take touch only. */
    _setupController() {
        if (this._hostModes.indexOf('embed') < 0) {
            return;
        }
        let proxy;
        someipBuilders.buildTypedProxy(IF_FRONTCCU, '1')
            .then((p) => { proxy = p; return proxy.init(); })
            .then(() => proxy.waitUntilAvailable())
            .then(() => proxy.statusRotaryEncoderState.subscribe((s) => this._drawn.frontCcu(s)))
            .then(() => logger.info('FrontCCU controller subscribed'))
            .catch((err) => logger.warn(`FrontCCU controller unavailable: ${err && err.message}`));
    }

    /* ---- RHMI ---- */

    /* At start the renderer's answer decides the first screens, unless it
     * takes longer than RENDERER_WAIT_MS. */
    _rendererAnswer() {
        this._drawn.connect();
        if (!this._hostModes.length || this._drawn.gpu.ready || this._drawn.mode) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this._drawn.removeListener('mode', done);
                this._drawn.gpu.removeListener('ready', done);
                resolve();
            };
            const timer = setTimeout(done, RENDERER_WAIT_MS);
            this._drawn.gpu.once('ready', done);
            this._drawn.on('mode', done);
        });
    }

    _setupRhmi() {
        const rhmi = this.rhmiApplication;
        const byName = byNameLookup(rhmi);
        const stateNames = Object.values(S).concat(KINDS.map((k) => LISTS[k].state));
        for (const name of stateNames) {
            this._states[name] = byName(name);
            if (!this._states[name]) {
                return Promise.reject(new Error(`uiDescription has no ${name}`));
            }
        }
        this._state = this._states[S.main];
        this._hmi = byName('storeHmiID8') ? 'ID8' : 'ID7';
        // the drawn screens' host states this HMI's description has (iDrive 8: no embed)
        const hosts = [];
        Object.keys(HOST_NAMES).forEach((mode) => {
            const names = PROXIES.map((n, d) => hostName(mode, d + 1));
            if (names.every((n) => byName(n))) {
                this._hostModes.push(mode);
                names.forEach((n, d) => hosts.push({ name: n, mode, depth: d + 1 }));
            }
        });
        hosts.forEach((h) => {
            this._states[h.name] = byName(h.name);
            stateNames.push(h.name);
            this._states[h.name].on('focus', (ev) => {
                logger.info(`${h.name} focus ${isTrue(ev && ev.focus)}`);
                if (h.mode === this._ui) {
                    this._drawn.hostFocus(h.depth, isTrue(ev && ev.focus));
                }
            });
            for (let i = 0; i < PROXIES[h.depth - 1]; i++) {
                const name = proxyName(h.mode, h.depth, i);
                this._components[name] = byName(name);
                this._bind(name, () => {
                    if (h.mode === this._ui) {
                        this._drawn.proxyPress(h.depth, i);
                    }
                });
                this._bindFocus(name, (value) => {
                    if (h.mode === this._ui) {
                        this._drawn.proxyFocus(h.depth, i, value);
                    }
                });
            }
        });
        this._hosts = hosts;
        const names = Object.values(C);
        KINDS.forEach((kind) => names.push(LISTS[kind].nav, LISTS[kind].list));
        names.forEach((name) => {
            this._components[name] = byName(name);
            if (!this._components[name]) {
                logger.warn(`BIND MISS: ${name} not found in uiDescription`);
            }
        });
        removeStaleQr();
        this._bind(C.check, () => this._checkNow());
        this._bind(C.safeModeOff, () => this._privileged({ op: 'safe-mode-off' }));
        this._bind(C.restart, () => {
            this._restartNote = null;
            this._openState(S.restart);
        });
        this._bind(C.restartCancel, () => this._closeState(S.restart));
        this._bind(C.restartConfirm, () => this._restart());
        KINDS.forEach((kind) => {
            this._bind(LISTS[kind].nav, () => this._openState(LISTS[kind].state));
            this._bind(LISTS[kind].list, (row) => this._onRow(kind, row));
        });
        this._bind(C.removeCancel, () => this._closeState(S.remove));
        this._bind(C.removeConfirm, () => this._remove());
        this._bind(C.removeAll, () => this._remove(this._removeTools().map((t) => t.id)));
        this._bind(C.navSources, () => this._openState(S.sources));
        this._bind(C.sourceList, (row) => this._onSource(row));
        this._bind(C.sourceAdd, () => this._addSource());
        this._bind(C.sourcePhone, () => this._openState(S.phone));
        this._bind(C.srcRemove, () => this._openState(S.sourceRemove));
        this._bind(C.sourceAccounts, () => this._openState(S.accounts));
        this._bind(C.accountList, (row) => this._onAccount(row));
        this._bind(C.accountSignIn, () => this._signIn());
        this._bind(C.accountAddToken, () => this._addToken());
        this._bind(C.accountRemoveCancel, () => this._closeState(S.accountRemove));
        this._bind(C.accountRemoveConfirm, () => this._removeAccount());
        this._bind(C.srcRemoveCancel, () => this._closeState(S.sourceRemove));
        this._bind(C.srcRemoveConfirm, () => this._removeSource());
        this._bind(C.loginCancel, () => this._cancelSignIn());
        this._bind(C.pickList, (row) => this._pickChannel(this._rows.pick[row]));
        this._bind(C.pickSignIn, () => this._signIn());
        this._bind(C.pickAddToken, () => this._pickAddToken());
        this._bind(C.pickRetry, () => this._probe());
        this._bind(C.navPhone, () => this._openState(S.phone));
        this._bind(C.srcCodeList, (row) => this._onCode(row));
        this._bind(C.srcAddCode, () => this._addCode(this._sourceId));
        this._bind(C.codeRemoveCancel, () => this._closeState(S.codeRemove));
        this._bind(C.codeRemoveConfirm, () => {
            this._closeState(S.codeRemove);
            this._removeCode(this._sourceId, this._codeId);
        });
        this._bind(C.offerCode, () => this._offer && this._addCode(this._offer.source));
        this._bind(C.phoneToggle, () => this._togglePhone());
        // Wi-Fi and the preferred connection: the drawn screens' presses (_act)
        this._bind(C.navWifi, () => this._openUplinkPage('wifi'));
        this._bind(C.navDNS, () => {
            this._dnsNote = null;
            this._openState(S.dns);
        });
        this._bind(C.dnsList, (row) => {
            const act = this._rows.dns[row];
            if (act) this._act(act);
        });
        this._bind(C.navPrefer, () => this._openUplinkPage('prefer'));
        this._bind(C.wifiPower, () => this._act({ do: 'wifi-power' }));
        this._bind(C.wifi5, () => this._act({ do: 'wifi-5ghz' }));
        this._bind(C.wifiScan, () => this._act({ do: 'wifi-scan' }));
        this._bind(C.wifiList, (row) => {
            const w = wifiOf({ connected: this._connected, st: this._st });
            const net = w && wifiNets(w).find((n) => n.ssid === this._rows.wifi[row]);
            this._act(net && netLine(w, net).act);
        });
        this._bind(C.preferList, (row) => {
            const u = this._connected && this._st && this._st.uplink;
            const kind = this._rows.prefer[row];
            if (u && typeof kind === 'string' && kind !== (u.preferred || '')) {
                this._act({ do: 'uplink-prefer', kind });
            }
        });
        this._bind(C.preferUsbPhone, () => this._act({ do: 'usb-phone' }));
        // Presses also arrive as the application's raw 'userEvent'; both paths
        // land in _press, which keeps a press delivered twice to one.
        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) {
                this._press(entry.name, entry.handler, Number((ev.parameterMap || {})[ROW_KEY]) || 0);
            }
            const focus = ev && ev.eventType === 'FOCUS' && this._focusById[Number(ev.sourceId)];
            if (focus) {
                focus(isTrue((ev.parameterMap || {})[VALUE_KEY]));
            }
        });
        rhmi.on('applicationStackChanged', (stack) => {
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) {
                return;
            }
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._visibleStates.clear();
                this._setVisible(false);
            }
        });
        rhmi.on('restoreHmi', () => {
            logger.info('RESTORE_HMI: re-pushing page content');
            this._forgetWritten();
            this._render();
        });
        // The app counts as visible while any of its states is: moving between
        // them hides one before showing the next, so a hide only takes effect
        // if nothing became visible meanwhile.
        // the page in focus: a confirm step closing gives it back to the page below
        stateNames.filter((name) => !hosts.some((h) => h.name === name)).forEach((name) => this._states[name].on('focus', (ev) => {
            if (isTrue(ev && ev.focus)) {
                this._focusedPage = name;
                this._render();
            }
        }));
        stateNames.forEach((name) => this._states[name].on('visible', (event) => {
            const host = hosts.find((h) => h.name === name);
            if (host) {
                logger.info(`${name} visible ${isTrue(event && event.visible)}`);
            }
            if (host && host.mode === this._ui) {
                this._drawn.hostVisible(host.depth, isTrue(event && event.visible));
            }
            if (isTrue(event && event.visible)) {
                this._visibleStates.add(name);
                (this._showing[name] || []).splice(0).forEach((resolve) => resolve());
                this._sawForeground = true;
                this._setVisible(true);
                this._render();
            } else {
                this._visibleStates.delete(name);
                clearTimeout(this._hideTimer);
                this._hideTimer = setTimeout(() => {
                    if (this._visibleStates.size === 0) {
                        this._setVisible(false);
                    }
                }, HIDE_SETTLE_MS);
            }
        }));
        this._stateNames = stateNames;
        this._stateOf = statesOf(stateNames.map((name) => [name, this._states[name]]), this._components);
        if (this._hostModes.length) {
            this._drawn.connect();
        }
        return Promise.resolve();
    }

    /* Sends the uiDescription's starting values of the states named (of
     * every state when the SDK does not say which state a component is on),
     * once each; resolves when they are in. Nothing is written to a
     * component before its state's values are in, so a starting value never
     * covers one the Store wrote. */
    _startingValues(names) {
        const all = this._stateOf ? names : this._stateNames;
        const sent = all.filter((name) => !this._valuesSent[name] && this._states[name]);
        sent.forEach((name) => {
            this._valuesSent[name] = Promise.resolve()
                .then(() => this._states[name].updateResources())
                .catch((err) => logger.warn(`starting values of ${name} failed: ${err && err.message}`))
                .then(() => { this._valuesIn.add(name); });
        });
        return Promise.all(all.map((name) => this._valuesSent[name])).then(() => {
            if (sent.length) {
                this._render();
            }
        });
    }

    /* Resolves once the state is visible, or after OPEN_SETTLE_MS. */
    _shown(name) {
        if (this._visibleStates.has(name)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            (this._showing[name] = this._showing[name] || []).push(resolve);
            setTimeout(resolve, OPEN_SETTLE_MS);
        });
    }

    /* The state has its starting values in. */
    _hasValues(state) {
        return this._stateOf ? this._valuesIn.has(state) : this._valuesIn.size === this._stateNames.length;
    }

    /* The component's state has its starting values in. */
    _writable(name) {
        return this._hasValues(this._stateOf && this._stateOf[name]);
    }

    /* ---- the screens in use ---- */

    /* The tile opens ui's entry state from now on; a Store on screen moves
     * to it now. */
    _useUi(ui) {
        if (ui === this._ui) {
            return;
        }
        logger.info(`screens: ${ui}`);
        this._ui = ui;
        if (i18n.useDrawn(ui !== 'widgets')) {
            this._languageChanged();
        }
        this._forgetWritten();
        this._render();
        if (this._startValuesSent && !this._visible) {
            this._startingValues([ROOTS[ui]]);
        }
        if (!this._entryUuid) {
            return;
        }
        const root = this._states[ROOTS[ui]];
        // the pages of the screens left, top first; the HMI keeps an entry state
        // (INVALID_COMPONENTID), so BACK passes through the one left once
        const roots = Object.keys(ROOTS).map((k) => ROOTS[k]);
        const left = Array.from(this._visibleStates).filter((n) => roots.indexOf(n) < 0).reverse();
        const mapping = Promise.resolve(this.rhmiApplication.mapEntryState(this._entryUuid, root))
            .catch((err) => logger.warn(`entry state ${ui}: ${err && err.message}`))
            .then(() => {
                if (this._entryMapping === mapping) {
                    this._entryMapping = null;
                }
            });
        this._entryMapping = mapping;
        if (this._visible) {
            this._openState(ROOTS[ui]);
            left.forEach((n) => this._closeState(n));
        }
    }

    _drawnUi() {
        return this._ui !== 'widgets';
    }

    /* Opens a page of either set of screens: the widget state named in S,
     * or the drawn page. */
    _openPage(kind, page) {
        if (this._drawnUi()) {
            this._drawn.push(page);
        } else {
            this._openState(S[kind]);
        }
    }

    _closePage(kind, pred) {
        if (this._drawnUi()) {
            this._drawn.closePage(pred);
            return Promise.resolve();
        }
        return this._closeState(S[kind]);
    }

    _pageShown(kind, pred) {
        return this._drawnUi() ? this._drawn.mode !== null && pred(this._drawn.top()) : this._visibleStates.has(S[kind]);
    }

    /* What the drawn screens show besides their own navigation. */
    _drawnModel() {
        const web = this._connected && this._st && this._st.web;
        const top = this._drawn.top();
        const onPhone = !!(top && top.name === 'phone');
        return { st: this._connected ? this._st : null, connected: this._connected && !!this._st, secret: !!readSecret(),
            version: this._version(), note: this._sourcesNote, login: this._login,
            webText: web && web.enabled && onPhone ? readFile(WEB_URL_FILE) : '', accountsNote: this._accountsNote,
            pick: this._pick && { repo: this._pick.repo, probe: this._pick.probe, query: this._pick.query,
                selected: this._pick.selected, searchError: this._pick.searchError, tokenNote: !!this._pick.tokenNote },
            uplinkNote: this._uplinkNote && this._uplinkNote.text, dnsNote: this._dnsNote, proxyNote: this._proxyNote, actionNote: this._actionNote, restartNote: this._restartNote,
            logsNote: this._logsNote, codeNote: this._codeNote, language: i18n.language() };
    }

    /* A press on the drawn screens (src/store_ui.js acts). */
    _act(act) {
        if (!act) {
            return;
        }
        logger.info(`press ${act.do}${act.id ? ` ${act.id}` : ''}`);
        switch (act.do) {
        case 'tab': this._drawn.setTab(act.tab); break;
        case 'filter': this._drawn.setFilter(act.filter); break;
        case 'back': this._back(); break;
        case 'check': this._checkNow(); break;
        case 'open':
            if (act.page.name === 'source' || act.page.name === 'offer') {
                this._freshCodeNote();
            }
            if (act.page.name === 'source') {
                this._sourceId = act.page.id;
                this._removingSource = null;
                this._removalRefused = false;
                this._sourcesNote = '';
            } else if (act.page.name === 'edit') {
                this._sourcesNote = '';
            } else if (act.page.name === 'confirm' && act.page.kind === 'account-remove') {
                this._tokenId = act.page.id;
            } else if (act.page.name === 'app') {
                this._actionNote = null;
            } else if (act.page.name === 'confirm' && act.page.kind === 'remove') {
                this._removeId = act.page.id;
                this._actionNote = null;
            } else if (act.page.name === 'confirm' && act.page.kind === 'undo') {
                this._undoId = act.page.id;
                this._actionNote = null;
            } else if (act.page.name === 'confirm' && act.page.kind === 'restart') {
                this._restartNote = null;
            } else if (act.page.name === 'dns') {
                this._dnsNote = null;
            } else if (act.page.name === 'proxy') {
                this._proxyNote = null;
            } else if (act.page.name === 'prefer' || act.page.name === 'wifi') {
                this._uplinkPageOpened(act.page.name);
            }
            this._drawn.push(act.page);
            break;
        case 'install': this._install(act.id); break;
        case 'cancel': this._privileged({ op: 'cancel', id: act.id }); break;
        case 'cancel-all': this._privileged({ op: 'cancel', all: true }); break;
        case 'update-all': {
            // the Store's own update last: it closes the Store
            const ids = (this._connected && this._st ? this._st.components : [])
                .filter((c) => c.status === 'update' && rowAction(c, this._st.busy) === 'install').map((c) => c.id);
            ids.filter((id) => id !== APP_ID).concat(ids.filter((id) => id === APP_ID)).forEach((id) => this._install(id));
            break;
        }
        case 'remove': this._removeId = act.id; this._remove(act.tools); break;
        case 'undo': this._undoId = act.id; this._undo(); break;
        case 'setup': this._setup(act.id); break;
        case 'restart': this._restart(); break;
        case 'safe-mode-off': this._privileged({ op: 'safe-mode-off' }); break;
        case 'source-name': this._editName(act.id); break;
        case 'source-address': this._editAddress(act.id); break;
        case 'source-channel': this._editChannel(act.id); break;
        case 'source-remove': this._sourceId = act.id; this._removeSource(); break;
        case 'account-remove': this._tokenId = act.id; this._removeAccount(); break;
        case 'add-source': this._addSource(); break;
        case 'add-token': this._addToken(); break;
        case 'code-add': this._addCode(act.source); break;
        case 'code-remove':
            this._drawn.closePage(isConfirm('code-remove'));
            this._removeCode(act.source, act.id);
            break;
        case 'sign-in': this._signIn(); break;
        case 'sign-in-cancel': this._cancelSignIn(); break;
        case 'phone': this._togglePhone(); break;
        case 'pick': this._pickChannel(act.channel); break;
        case 'find-branch': this._findBranch(); break;
        case 'pick-retry': this._probe(); break;
        case 'pick-add-token': this._pickAddToken(); break;
        case 'key': this._key(act.key); break;
        case 'wifi-power': {
            const w = wifiOf({ connected: this._connected, st: this._st });
            if (w) {
                this._uplink({ op: 'wifi-enable', on: !w.enabled });
            }
            break;
        }
        case 'wifi-5ghz': {
            const w = wifiOf({ connected: this._connected, st: this._st });
            if (w) {
                this._uplink({ op: 'wifi-5ghz', on: !w.allow5ghz });
            }
            break;
        }
        case 'wifi-scan': this._uplink({ op: 'wifi-scan' }); break;
        case 'wifi-join': this._uplink({ op: 'wifi-connect', ssid: act.ssid }); break;
        case 'wifi-password': this._wifiPassword(act.ssid); break;
        case 'wifi-forget':
            this._drawn.closePage(isConfirm('wifi-forget'));
            this._uplink({ op: 'wifi-forget', ssid: act.ssid });
            break;
        case 'uplink-prefer': this._uplink({ op: 'uplink-prefer', kind: act.kind }); break;
        case 'usb-phone': {
            const u = this._connected && this._st && this._st.uplink;
            if (u && typeof u.usbPhone === 'boolean') {
                this._uplink({ op: 'usb-phone', on: !u.usbPhone });
            }
            break;
        }
        case 'dns-test': this._sendDNS({ op: 'dns-test' }); break;
        case 'dns-set':
            if (act.server === 'custom') {
                const server = dnsOf({ connected: this._connected, st: this._st });
                this._spell('DNS', (m) => { this._dnsNote = sourcesMessage(m); this._render(); },
                    { label: tr("Address"), text: /^[0-9]/.test(server) ? server : '', layout: 'text', symbols: true, max: 15 }).then((s) => {
                    if (s && s.trim()) {
                        if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s.trim())) {
                            this._dnsNote = tr("Enter a valid IPv4 address");
                            this._render();
                            return;
                        }
                        this._sendDNS({ op: 'dns-set', server: s.trim() });
                    }
                });
            } else {
                this._sendDNS({ op: 'dns-set', server: act.server });
            }
            break;
        case 'proxy-toggle': {
            const p = proxyOf({ connected: this._connected, st: this._st });
            if (p && p.on) {
                this._setProxy('');
            } else {
                this._editProxy();
            }
            break;
        }
        case 'proxy-edit': this._editProxy(); break;
        case 'logs-save':
            logger.info('save logs');
            this._logsNote = this._privileged({ op: 'logs-save' }) ? null : notSentWhy();
            break;
        case 'stats-toggle': {
            const s = statsOf({ connected: this._connected, st: this._st });
            if (s) {
                logger.info(`usage statistics ${s.on ? 'off' : 'on'}`);
                this._privileged({ op: 'stats', on: !s.on });
            }
            break;
        }
        default: break;
        }
        this._render();
    }

    /* The Wi-Fi and preferred-connection pages open without the last
     * refusal; Wi-Fi's asks for a scan. */
    _uplinkPageOpened(name) {
        const w = wifiOf({ connected: this._connected, st: this._st });
        this._uplinkNote = null;
        if (name === 'wifi' && w && w.enabled && !w.scanning) {
            this._uplink({ op: 'wifi-scan' });
        }
    }

    _openUplinkPage(name) {
        this._uplinkPageOpened(name);
        this._openState(S[name]);
    }

    /* A request for the uplink, which the updater relays; its refusal shows
     * on the Wi-Fi and preferred-connection pages. */
    _uplink(req) {
        this._uplinkNote = null;
        if (!this._privileged(req)) {
            this._uplinkNote = { text: notSentWhy() };
        }
    }

    /* A secured network not saved yet: its password, typed (iDrive 8's
     * drawn screens: the drawn keyboard's word keys and symbols; else the
     * HMI's speller), goes to the updater and is not kept. */
    _wifiPassword(ssid) {
        this._uplinkNote = null;
        this._spell(ssid, (m) => { this._uplinkNote = { text: sourcesMessage(m) }; this._render(); },
            { label: tr("Password"), layout: 'text', symbols: true, go: tr("Connect"), min: 8, max: 63, secret: 'password' }).then((psk) => {
            if (!psk) {
                return;
            }
            if (!/^[\x20-\x7e]{8,63}$/.test(psk)) {
                this._uplinkNote = { text: tr("A Wi-Fi password is 8 to 63 letters, digits and symbols") };
                this._render();
                return;
            }
            logger.info('wifi: join with a password');
            this._uplink({ op: 'wifi-connect', ssid, psk });
            this._render();
        });
    }

    /* The proxy's address, typed (iDrive 8's drawn screens: the drawn
     * keyboard; else the HMI's speller), checked here and by the updater,
     * which keeps it. */
    _editProxy() {
        this._proxyNote = null;
        const p = proxyOf({ connected: this._connected, st: this._st });
        // a user name and password are not shown, so an address with them is typed again in full
        const text = p && p.on && p.address && !p.auth ? `${p.kind}://${p.address}` : '';
        this._spell(tr("Proxy"), (m) => { this._proxyNote = sourcesMessage(m); this._render(); },
            { label: tr("Address"), text, layout: 'text', symbols: true, max: 300 }).then((url) => {
            const typed = (url || '').trim();
            if (!typed) {
                return;
            }
            const why = proxyUrlError(typed);
            if (why) {
                this._proxyNote = why;
                this._render();
                return;
            }
            this._setProxy(typed);
        });
    }

    _sendDNS(req) {
        this._dnsNote = this._privileged(req) ? null : tr("Unavailable");
        this._render();
    }

    _setProxy(url) {
        this._proxyNote = null;
        // the address can hold a password: only whether one is set goes to the log
        logger.info(`proxy ${url ? 'set' : 'off'}`);
        if (!this._privileged({ op: 'proxy-set', url })) {
            this._proxyNote = notSentWhy();
        }
        this._render();
    }

    /* A widget state opens with its starting values in; a drawn screen's
     * host state gets them once it shows. */
    _openState(name) {
        if (this._shutdownPromise) {
            return Promise.resolve();
        }
        this._render();
        const open = () => Promise.resolve(this.rhmiApplication.openState(this._states[name] || name))
            .catch((err) => logger.warn(`openState ${name} failed: ${err && err.message}`));
        if (this._hosts.some((h) => h.name === name)) {
            return open().then(() => { this._shown(name).then(() => this._startingValues([name])); });
        }
        return this._hasValues(name) ? open() : this._startingValues([name]).then(open);
    }

    _closeState(name) {
        return Promise.resolve(this.rhmiApplication.closeState(this._states[name] || name))
            .catch((err) => logger.warn(`closeState ${name} failed: ${err && err.message}`));
    }

    _checkNow() {
        if (this._connected && this._st && !this._st.catalog.checking) {
            this._send({ op: 'check' });
        }
    }

    /* The confirm step's Restart, greyed out while an install runs or waits;
     * the updater refuses it then too, and says why in rebootError. */
    _restart() {
        const m = { connected: this._connected, st: this._st };
        if (restartShown(m) && !canRestart(m)) {
            return;
        }
        this._closePage('restart', isConfirm('restart'));
        logger.info('restart head unit');
        this._restartNote = this._privileged({ op: 'reboot' }) ? null : notSentWhy();
        this._render();
    }

    /* Sends a request that needs the updater's secret; without the secret
     * file nothing is sent. */
    _privileged(req) {
        const secret = readSecret(true);
        if (!secret) {
            logger.warn(`${req.op}: no updater secret in ${SECRET_FILE}`);
            return false;
        }
        return this._send(Object.assign({}, req, { secret }));
    }

    _send(req) {
        this._lastOp = req.op;
        return this._client.send(req);
    }

    _bind(name, handler) {
        const comp = this._components[name];
        if (!comp) {
            return;
        }
        let id = null;
        try {
            id = comp.getId();
        } catch (e) {
            id = null;
        }
        if (id !== null) {
            this._actionById[Number(id)] = { name, handler };
        }
        comp.on('action', (ev) => this._press(name, handler, Number(ev && ev.row) || 0));
    }

    /* Focus events of a proxy, from the component or the raw userEvent. */
    _bindFocus(name, handler) {
        const comp = this._components[name];
        if (!comp) {
            return;
        }
        try {
            this._focusById[Number(comp.getId())] = handler;
        } catch (e) {
            /* no id: the component's own events only */
        }
        comp.on('focus', (ev) => handler(isTrue(ev && ev.value)));
    }

    _press(name, handler, row) {
        const now = Date.now();
        const key = `${name}.${row}`;
        if (now - (this._lastPress[key] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[key] = now;
        logger.info(`BUTTON ACTION ${name} row ${row}`);
        try {
            handler(row);
        } catch (err) {
            logger.warn(`${name} failed: ${err && err.message}`);
        }
    }

    _component(id) {
        return (this._connected && this._st && id && this._st.components.find((c) => c.id === id)) || null;
    }

    /* The installed tools only the component the Remove confirm step names requires. */
    _removeTools() {
        const row = this._component(this._removeId);
        return row ? requiredAlone(this._st.components, row) : [];
    }

    _source(id) {
        const sources = this._connected && this._st && this._st.sources;
        return (Array.isArray(sources) && id && sources.find((s) => s.id === id)) || null;
    }

    _token(id) {
        const tokens = this._connected && this._st && this._st.tokens;
        return (Array.isArray(tokens) && id && tokens.find((t) => t.id === id)) || null;
    }

    _onRow(kind, i) {
        const key = this._rows[kind][i];
        if (typeof key === 'string' && key.indexOf(OFFER_ROW) === 0) {
            const [source, id] = key.slice(OFFER_ROW.length).split('\0');
            this._offer = { source, id };
            this._freshCodeNote();
            this._openState(S.offer);
            return;
        }
        const row = this._component(key);
        if (!row) {
            return;
        }
        const action = rowAction(row, this._st.busy);
        if (action === 'install') {
            this._install(row.id);
        } else if (action === 'setup') {
            this._setup(row.id);
        } else if (action === 'remove') {
            this._removeId = row.id;
            this._actionNote = null;
            this._openPage('remove', { name: 'confirm', kind: 'remove', id: row.id });
        }
    }

    _install(id) {
        const row = this._component(id);
        if (row && rowAction(row, this._st.busy) === 'install') {
            logger.info(`install ${row.id} ${row.version}`);
            this._send({ op: 'install', id: row.id });
        }
    }

    /* tools: the ones only it requires that go with it, as its confirm step listed them. */
    _remove(tools) {
        this._closePage('remove', isConfirm('remove'));
        const row = this._component(this._removeId);
        if (row && removable(row, this._st.busy)) {
            const along = Array.isArray(tools) && tools.length ? { tools } : {};
            logger.info(`uninstall ${row.id}${along.tools ? ` with ${tools.join(', ')}` : ''}`);
            if (!this._privileged(Object.assign({ op: 'uninstall', id: row.id }, along))) {
                this._actionNote = { id: row.id, op: 'uninstall', error: notSentWhy(), by: null };
                this._render();
            }
        }
    }

    /* Set up: the tool's install step, which a firmware update left for it (the updater's setup). */
    _setup(id) {
        const row = this._component(id);
        if (row && rowAction(row, this._st.busy) === 'setup') {
            logger.info(`set up ${row.id}`);
            this._privileged({ op: 'setup', id: row.id });
        }
    }

    /* Undo update: the component back to its version before (the updater's rollback). */
    _undo() {
        this._drawn.closePage(isConfirm('undo'));
        const row = this._component(this._undoId);
        if (row && undoable(row, this._st.busy)) {
            logger.info(`back to ${row.previous}: ${row.id}`);
            if (!this._privileged({ op: 'rollback', id: row.id })) {
                this._actionNote = { id: row.id, op: 'rollback', error: notSentWhy(), by: null };
                this._render();
            }
        }
    }

    _onSource(i) {
        const src = this._source(this._rows.source[i]);
        if (src) {
            this._freshCodeNote();
            this._sourceId = src.id;
            this._removingSource = null;
            this._removalRefused = false;
            this._openPage('source', { name: 'source', id: src.id });
        }
    }

    /* A press on a code of the source's widget page: its Remove confirm step. */
    _onCode(i) {
        const src = this._source(this._sourceId);
        const code = src && (src.codes || []).find((c) => c.id === this._rows.code[i]);
        if (code) {
            this._codeId = code.id;
            this._openState(S.codeRemove);
        }
    }

    /* Enter licence code / Add licence code: the speller's text goes to the updater, which
     * reads the source with it and keeps it unless the source refuses it;
     * the line under the button says what came of it. */
    _addCode(sourceId) {
        const src = this._source(sourceId);
        if (!src || !Array.isArray(src.codes)) {
            return;
        }
        this._endCodeAdd(null);
        const note = (m) => this._codeMsg(sourceId, m);
        this._spell(tr("Enter licence code"), note, { secret: true, max: 64 }).then((text) => {
            const code = (text || '').trim();
            if (!code) {
                return;
            }
            if (!CODE.test(code)) {
                note({ kind: 'invalid' });
                return;
            }
            logger.info(`add a code to ${sourceId}`);
            if (!this._connected || !this._st || !this._privileged({ op: 'code-add', source: sourceId, code })) {
                note({ kind: 'refused', error: notSentWhy() });
                return;
            }
            const now = this._source(sourceId);
            const before = new Set((now && now.codes || []).map((c) => c.id));
            this._codeAdding = { source: sourceId, before, timer: setTimeout(() => this._endCodeAdd(null), CODE_ADD_MS) };
            note({ kind: 'checking' });
        });
    }

    /* A state whose source has a code it did not have before the code-add ends it. */
    _codeAdded(st) {
        const pending = this._codeAdding;
        const src = pending && (st.sources || []).find((x) => x.id === pending.source);
        if (src && (src.codes || []).some((c) => !pending.before.has(c.id))) {
            this._endCodeAdd({ kind: 'added' });
        }
    }

    _endCodeAdd(m) {
        const pending = this._codeAdding;
        if (pending) {
            clearTimeout(pending.timer);
            this._codeAdding = null;
        }
        if (m || pending) {
            this._codeMsg(pending ? pending.source : null, m);
        }
    }

    _codeMsg(source, m) {
        this._codeNote = m && source ? { source, text: codeMessage(m), error: m.kind !== 'checking' && m.kind !== 'added' } : null;
        this._render();
    }

    /* A page opened afresh starts without the last code's line, unless a code is being added. */
    _freshCodeNote() {
        if (!this._codeAdding) {
            this._codeNote = null;
        }
    }

    _removeCode(sourceId, id) {
        const src = this._source(sourceId);
        if (src && (src.codes || []).some((c) => c.id === id)) {
            logger.info(`remove a code of ${sourceId}`);
            this._codeNote = null;
            this._codeRemoving = sourceId;
            this._privileged({ op: 'code-remove', source: sourceId, id });
        }
    }

    _signIn() {
        this._login = { waiting: true, refusal: null };
        if (this._privileged({ op: 'login-start' })) {
            logger.info('GitHub sign-in');
            this._openPage('login', { name: 'login' });
        } else {
            this._login.waiting = false;
        }
    }

    _onAccount(i) {
        const token = this._token(this._rows.token[i]);
        if (token) {
            this._tokenId = token.id;
            this._openPage('accountRemove', { name: 'confirm', kind: 'account-remove', id: token.id });
        }
    }

    /* The Remove account confirm step's Remove; the updater reads the
     * account's sources again with the accounts left. */
    _removeAccount() {
        this._closePage('accountRemove', isConfirm('account-remove'));
        const token = this._token(this._tokenId);
        if (token) {
            logger.info(`remove account ${token.id}`);
            this._privileged({ op: 'token-remove', id: token.id });
        }
    }

    _cancelSignIn() {
        this._privileged({ op: 'login-cancel' });
        this._closePage('login', isPage('login'));
    }

    /* The source Remove confirm step's Remove: back to the source's page,
     * which closes itself once the updater has removed the source or refused
     * to (_leaveRemovedSource). Closing both states here leaves the closed
     * page in the HMI's BACK history. */
    _removeSource() {
        const src = this._source(this._sourceId);
        this._note(null);
        // the page closes once the HMI gives it the focus back (_leaveRemovedSource)
        this._focusedPage = null;
        this._closePage('sourceRemove', isConfirm('source-remove'));
        if (src && sourceActions(src).remove) {
            logger.info(`remove source ${src.id}`);
            this._removingSource = src.id;
            this._removalRefused = false;
            if (!this._privileged({ op: 'source-remove', id: src.id })) {
                this._removalRefused = true;
                const error = notSentWhy();
                this._note({ kind: 'refused', op: 'source-remove', error });
            }
        }
    }

    /* Closes the page of the source being removed once the HMI has given it
     * the focus back (the confirm step closed): a close sent while the confirm
     * step is still closing is lost. _render calls it again on every focus. */
    _leaveRemovedSource() {
        const focused = this._drawnUi() ? this._focusedPage === 'drawn:source' : this._focusedPage === S.source;
        if (this._removingSource && this._removingSource === this._sourceId && focused && this._pageShown('source', isPage('source'))) {
            this._removingSource = null;
            this._removalRefused = false;
            this._visibleStates.delete(S.source);
            this._closePage('source', isPage('source'));
        }
    }

    _note(m) {
        this._sourcesNote = m ? sourcesMessage(m) : '';
        this._render();
    }

    /* The speller's text; null when the driver left it without OK or it
     * could not be opened (the status line says so); undefined when a newer
     * speller replaced it. On iDrive 8's drawn screens the text is typed on
     * the drawn keyboard instead (_type, with opts). */
    _spell(title, note, opts) {
        const seq = ++this._spellSeq;
        if (this._hmi === 'ID8' && this._drawnUi()) {
            return this._type(Object.assign({ title }, opts)).then((text) => (seq === this._spellSeq ? text : undefined));
        }
        // the HMI's speller types the letter in focus when the push that opened it is let go
        const released = this._drawn.released();
        const open = () => (seq === this._spellSeq ? this._hmiSpell(seq, title, note, opts) : undefined);
        return released ? released.then(open) : open();
    }

    _hmiSpell(seq, title, note, opts) {
        // the HMI gives the focus back to a page once the speller has closed (_showPick)
        this._focusedPage = null;
        // the speller is the HMI's: the renderer's layer is not drawn over it
        this._drawn.suspend(true);
        this._spelling = true;
        this._spellerSeq = seq;
        // only the speller up now gives the renderer's layer back
        const closed = () => {
            if (this._spellerSeq === seq) {
                this._spelling = false;
                this._drawn.suspend(false);
            }
        };
        // loaded with the first speller (mgu-app.json onDemand)
        return require('./speller.js').spell(this, title, this._hmi, opts && opts.text).then((text) => {
            closed();
            return text;
        }, (err) => {
            closed();
            throw err;
        }).catch((err) => {
            logger.warn(`speller: ${err && err.message}`);
            if (seq === this._spellSeq) {
                (note || ((m) => this._note(m)))({ kind: 'speller', error: err && err.message });
            }
            return null;
        }).then((text) => (seq === this._spellSeq ? text : undefined));
    }

    /* Text typed on the drawn keyboard: the type page (src/store_ui.js, its
     * opts) over the page on top. Its Enter key gives the text; leaving the
     * page (BACK, a tab, the widget screens taking over) or a newer page
     * gives null. */
    _type(opts) {
        if (this._typing) {
            this._typed(null);
        }
        return new Promise((resolve) => {
            const page = Object.assign({ name: 'type', text: '', shift: false, sym: false }, opts);
            const typing = { page, resolve, under: null };
            this._typing = typing;
            typing.under = this._drawn.push(page);
        });
    }

    _key(key) {
        const page = this._typing && this._typing.page;
        if (page && this._drawn.top() === page && typeKey(page, key)) {
            this._typed(page.text);
        }
    }

    /* A page's back item: the keyboard's page closes as with OK, but gives no text. */
    _back() {
        if (this._typing && this._drawn.top() === this._typing.page) {
            this._typed(null);
        } else {
            this._drawn.pop();
        }
    }

    /* Closes the keyboard's page: the page it took the place of at the
     * last depth comes back, else the page below gets the focus back. The
     * HMI's BACK closes the last depth's host state with the page: a repo's
     * page it took the place of opens again once the focus is back. */
    _typed(text) {
        const typing = this._typing;
        this._typing = null;
        if (this._drawnUi() && this._drawn.top() === typing.page) {
            // the HMI gives the focus back to the page below once this one has closed (_showPick)
            this._focusedPage = null;
            if (typing.under) {
                this._drawn.restore(typing.under);
                this._focusedPage = `drawn:${typing.under.name}`;
            } else {
                this._drawn.pop();
            }
        } else if (this._drawnUi()) {
            if (this._focusedPage === `drawn:${typing.page.name}`) {
                this._focusedPage = null;
            }
            if (this._pick && typing.under && isPage('pick')(typing.under) && this._drawn.stack.length === DEPTHS - 1) {
                this._pick.open = false;
            }
        }
        // a repo's page that waited for the keyboard opens once the focus is back
        if (this._pick && !this._pick.open) {
            this._awaitFocus(this._pick);
        }
        typing.resolve(text);
    }

    _findBranch() {
        const pick = this._pick;
        if (!pick) {
            return;
        }
        const page = this._drawn.top();
        const filter = (query) => {
            if (pick !== this._pick || page !== this._drawn.top() || query === undefined) return;
            if (query !== null) {
                pick.query = query.trim();
                page.start = 0;
            }
            this._render();
        };
        if (pick.query) {
            filter('');
        } else {
            pick.searchError = null;
            this._spell(tr("Find branch"), (m) => { pick.searchError = sourcesMessage(m); }).then(filter);
        }
    }

    _addSource() {
        this._note(null);
        this._spell(tr("Add source")).then((text) => {
            const typed = (text || '').trim();
            if (!typed) {
                return;
            }
            const source = parseSource(typed);
            if (source && source.type === 'github' && !source.channel) {
                this._startPick(source.repo);
            } else if (source) {
                this._sendSource(source);
            } else {
                this._note({ kind: 'invalid-source', text: typed });
            }
        });
    }

    /* Edit source's rows: the speller opens with what the source has. OK with an
     * empty name takes it away. */
    _editName(id) {
        const src = this._source(id);
        if (!src) {
            return;
        }
        this._note(null);
        this._spell(tr("Name"), null, { text: src.name || '', layout: 'text', symbols: true, max: 64 }).then((text) => {
            if (typeof text === 'string' && text.trim() !== (src.name || '')) {
                this._sendEdit({ id, name: text.trim() });
            }
        });
    }

    _editAddress(id) {
        const src = this._source(id);
        if (!src) {
            return;
        }
        this._note(null);
        this._spell(tr("Address"), null, { text: src.label, max: 2048 }).then((text) => {
            const typed = (text || '').trim();
            if (!typed || typed === src.label) {
                return;
            }
            const source = parseSource(typed);
            if (source && source.type === 'github' && !source.channel) {
                this._startPick(source.repo, id);
            } else if (source) {
                this._sendEdit(Object.assign({ id }, source));
            } else {
                this._note({ kind: 'invalid-source', text: typed });
            }
        });
    }

    _editChannel(id) {
        const src = this._source(id);
        if (src) {
            this._startPick(src.label, id);
        }
    }

    _sendEdit(edit) {
        logger.info(`edit source ${edit.id}`);
        if (!this._privileged(Object.assign({ op: 'source-edit' }, edit))) {
            this._note({ kind: 'refused', op: 'source-edit', error: notSentWhy() });
        }
    }

    /* Add token: the speller's text goes to the updater, which asks GitHub
     * whose it is before it stores it; the status line says what came of it. */
    _addToken() {
        this._endTokenAdd(null);
        this._spell(tr("GitHub token"), (m) => this._accountNote(m), { secret: true }).then((text) => {
            const token = (text || '').trim();
            if (!token) {
                return;
            }
            logger.info('add token');
            // the tokens it had are what a new one is told from: only with the updater's state at hand
            if (!this._connected || !this._st || !this._privileged({ op: 'token-add', token })) {
                this._accountNote({ kind: 'refused', error: notSentWhy() });
                return;
            }
            const before = new Set((this._st.tokens || []).map((t) => t.id));
            this._tokenAdding = { before, timer: setTimeout(() => this._endTokenAdd(null), TOKEN_ADD_MS) };
            this._accountNote({ kind: 'checking' });
        });
    }

    /* A state with a token the updater did not have before the token-add
     * ends it. A token it had already brings none: the timeout clears the
     * status line then. */
    _tokenAdded(st) {
        const pending = this._tokenAdding;
        const added = pending && (st.tokens || []).find((t) => !pending.before.has(t.id));
        if (added) {
            this._endTokenAdd({ kind: 'added', label: tokenLabel(added) });
        }
    }

    _endTokenAdd(m) {
        if (this._tokenAdding) {
            clearTimeout(this._tokenAdding.timer);
            this._tokenAdding = null;
        }
        this._accountNote(m);
    }

    _accountNote(m) {
        this._accountsNote = { text: m ? tokenMessage(m) : '', error: !!m && m.kind !== 'checking' && m.kind !== 'added' };
        this._render();
    }

    _sendSource(source) {
        logger.info(`add source ${source.type === 'github' ? source.repo : '(https)'}` +
            `${source.channel ? ` on ${source.channel}` : ''}`);
        if (!this._privileged(Object.assign({ op: 'source-add' }, source))) {
            const error = notSentWhy();
            this._note({ kind: 'refused', op: 'source-add', error });
        }
    }

    /* A repo typed without a branch: the updater says what it has. Its page
     * opens only once the HMI has given the focus back from the speller (or
     * FOCUS_BACK_MS after it closed): a page opened while the speller is
     * still closing is closed again by the focus coming back below it.
     * edit: the source whose repo or channel is changed. */
    _startPick(repo, edit) {
        this._endPick();
        const pick = { repo, edit, probe: null, tokens: '', back: false, open: false };
        this._awaitFocus(pick);
        this._pick = pick;
        if (this._probe()) {
            this._note({ kind: 'checking', repo });
        }
    }

    _awaitFocus(pick) {
        clearTimeout(pick.timer);
        pick.back = false;
        pick.timer = setTimeout(() => {
            pick.back = true;
            this._render();
        }, FOCUS_BACK_MS);
    }

    _endPick() {
        if (this._pick) {
            [this._pick.timer, this._pick.answerTimer, this._pick.goneTimer].forEach((t) => clearTimeout(t));
            this._pick = null;
        }
    }

    _probe() {
        const pick = this._pick;
        if (!pick) {
            return false;
        }
        pick.probe = null;
        pick.tokens = this._tokenIds();
        clearTimeout(pick.answerTimer);
        logger.info(`probe ${pick.repo}`);
        if (!this._privileged(Object.assign({ op: 'source-probe', repo: pick.repo }, pick.edit ? { id: pick.edit } : {}))) {
            pick.probe = { status: 'refused', error: notSentWhy() };
        } else {
            pick.answerTimer = setTimeout(() => this._probeFailed('the updater did not answer'), PROBE_MS);
        }
        this._render();
        return !pick.probe;
    }

    /* A question the updater will not answer (it went away, or took too long). */
    _probeFailed(error) {
        const pick = this._pick;
        if (pick && !pick.probe) {
            clearTimeout(pick.answerTimer);
            pick.probe = { status: 'error', error };
            logger.info(`probe ${pick.repo}: ${error}`);
            this._render();
        }
    }

    /* Add token on a repo's page: its status shows there until the repo is asked about again. */
    _pickAddToken() {
        if (this._pick) {
            this._pick.tokenNote = true;
        }
        this._addToken();
    }

    _tokenIds() {
        return (this._connected && this._st && Array.isArray(this._st.tokens) ? this._st.tokens : []).map((t) => t.id).join(',');
    }

    _probed(answer) {
        const pick = this._pick;
        if (pick && !pick.probe && answer && answer.repo === pick.repo) {
            clearTimeout(pick.answerTimer);
            pick.probe = answer;
            pick.tokenNote = false;
            logger.info(`probe ${pick.repo}: ${answer.status}`);
            // nothing listed (no release, tag or branch a channel takes): added as typed, and the updater picks
            if (answer.status === 'ok' && !pickOptions(answer).length && pick.open) {
                this._pickChannel(null);
            }
            this._render();
        }
    }

    /* A repo no account reached is asked about again once the accounts change. */
    _reprobe() {
        const pick = this._pick;
        if (pick && pick.open && pick.probe && pick.probe.status === 'auth-needed' && this._tokenIds() !== pick.tokens) {
            this._probe();
        }
    }

    /* Wait for the keyboard to yield focus before opening another host. */
    _showPick() {
        const pick = this._pick;
        if (!pick || pick.open || !pick.probe || this._typing || !(pick.back || this._focusedPage !== null)) {
            return;
        }
        const options = pickOptions(pick.probe);
        if (!options.length && pick.probe.status === 'ok') {
            this._pickChannel(null);
        } else if (options.length || pick.probe.status === 'auth-needed') {
            pick.open = true;
            clearTimeout(pick.timer);
            this._sourcesNote = '';
            this._openPage('pick', { name: 'pick' });
        } else {
            this._endPick();
            this._note({ kind: 'refused', op: pick.edit ? 'source-edit' : 'source-add', error: probeStatus(pick.probe) });
        }
    }

    /* Adds the repo being added on channel (null: none, the updater picks). */
    _pickChannel(channel) {
        const pick = this._pick;
        if (!pick || pick.selected || channel === undefined) {
            return;
        }
        if (channel === 'branch' || channel === 'cancel') {
            pick.branches = channel === 'branch';
            this._render();
            return;
        }
        // editing, the branches took the repo's page's place at the last depth
        if (this._drawnUi() && !pick.edit && this._drawn.top().name === 'branches') {
            pick.selected = channel.slice('branch:'.length);
            this._drawn.pop();
        } else {
            this._endPick();
            if (pick.open) {
                this._closePage('pick', isPickPage);
            }
        }
        this._note(null);
        // the repo as GitHub spells it (the speller types capitals first)
        const source = Object.assign({ type: 'github', repo: (pick.probe && pick.probe.name) || pick.repo }, channel ? { channel } : {});
        if (pick.edit) {
            this._sendEdit(Object.assign({ id: pick.edit }, source));
        } else {
            this._sendSource(source);
        }
    }

    /* Whether the repo's page is open: on the drawn stack, or its state (or
     * the sign-in page opened from it) visible. */
    _pickShown() {
        return this._drawnUi() ? this._drawn.stack.some(isPickPage)
            : this._visibleStates.has(S.pick) || this._visibleStates.has(S.login);
    }

    /* The repo's page left (BACK) ends the repo being added, once it stays
     * gone HIDE_SETTLE_MS; the speller or the drawn keyboard over it does not. */
    _leavePick() {
        const pick = this._pick;
        if (!pick || !pick.open) {
            return;
        }
        if (this._pickShown()) {
            pick.shown = true;
            clearTimeout(pick.goneTimer);
            pick.goneTimer = null;
        } else if (pick.shown && !this._spelling && !this._typing && !pick.goneTimer) {
            pick.goneTimer = setTimeout(() => {
                pick.goneTimer = null;
                if (this._pick === pick && !this._spelling && !this._typing && !this._pickShown()) {
                    logger.info(`left ${pick.repo}`);
                    this._endPick();
                }
            }, HIDE_SETTLE_MS);
        }
    }

    _togglePhone() {
        const web = this._connected && this._st && this._st.web;
        if (web) {
            logger.info(`phone access ${web.enabled ? 'off' : 'on'}`);
            this._privileged({ op: 'web', enable: !web.enabled });
        }
    }

    /* The app manager inserts the public tile from application.json, with its
     * name and icon from the manager's own bundles, and hands it to the app at
     * start; the SDK emits 'entryPointExecute' on a tap. The app leaves the
     * name and icon alone: its own bundles end with its process, and a tile
     * pointing at them shows no name once the manager stops the app. */
    _registerEntryPoints() {
        const descriptions = (this.appDescription &&
            this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find(
            (ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by the manager'));
        }
        const description = ours.getDescription();
        let mapped = null;
        const map = () => {
            mapped = ROOTS[this._ui];
            return this.rhmiApplication.mapEntryState(description.uuid, this._states[mapped]);
        };
        // the renderer can answer while the tile is being mapped: it follows
        return ours.init()
            .then(map)
            .then(() => (mapped === ROOTS[this._ui] ? undefined : map()))
            .then(() => { this._entryUuid = description.uuid; })
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => logger.info(`entry point ${description.name} ENABLED`));
    }

    /* A tap on the tile of a running Store comes twice, as the entry
     * point's execute and as a visibility change: the open the first
     * started answers the second, while the Store has not been hidden
     * since, up to ENTRY_TWICE_MS. */
    _onEntryPointExecute(uuid, fallback = true) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) {
            return Promise.resolve();
        }
        const last = this._entryOpen;
        if (last && last.uuid === uuid && Date.now() - last.at < ENTRY_TWICE_MS) {
            return last.done;
        }
        // The HMI takes a tap's entry state only while its "Loading app..."
        // is up, 10 s from the tap; after that it refuses it (INVALID_UUID),
        // and the Store opens its first screen directly (fallback: a tap, or a
        // start that brings it to the front). The open goes out before anything
        // the screen shows; while a remap of the tile is under way (_useUi), it
        // waits for that.
        const open = () => this.rhmiApplication.openEntryState(uuid);
        const opened = Promise.resolve(this._entryMapping ? this._entryMapping.then(open) : open());
        this._sawForeground = true;
        this._setVisible(true);
        const done = opened.catch((err) => {
            const msg = String(err && (err.message || err));
            if (this._shutdownPromise || !fallback || !/INVALID_UUID/.test(msg)) {
                logger.warn(`openEntryState failed: ${msg}`);
                return undefined;
            }
            logger.info(`openEntryState refused; opening ${ROOTS[this._ui]}`);
            return this._openState(ROOTS[this._ui]);
        });
        this._entryOpen = { uuid, at: Date.now(), done };
        return done;
    }

    /* ---- rendering ---- */

    /* Everything is written again on the next render, QR codes included. */
    _forgetWritten() {
        this._written = {};
        Object.keys(this._qr).forEach((k) => { this._qr[k].key = null; });
    }

    /* Writes a cell only when its value changed, so the state stream (every
     * 250 ms while downloading) costs the HMI one write per changed cell. */
    _set(name, cell, value, type, row = 0) {
        const comp = this._components[name];
        if (this._hmi === 'ID8' && !ID8_LABELS.has(name)) {
            if (cell === 'Progress') {
                return;
            }
            cell = ID8_CELLS[cell] || cell;
        }
        const key = `${name}.${row}.${cell}`;
        if (!comp || this._written[key] === value || !this._writable(name)) {
            return;
        }
        this._written[key] = value;
        Promise.resolve(comp.setValue(row, cell, value, type))
            .catch((err) => logger.warn(`render ${key} failed: ${err && err.message}`));
    }

    _show(name, visible) {
        const comp = this._components[name];
        const key = `${name}.visible`;
        if (!comp || this._written[key] === visible || !this._writable(name)) {
            return;
        }
        this._written[key] = visible;
        Promise.resolve(comp.setProperty('Visible', visible ? 1 : 0, 'UInt'))
            .catch((err) => logger.warn(`visibility ${name} failed: ${err && err.message}`));
    }

    _enable(name, on) {
        const comp = this._components[name];
        const key = `${name}.enabled`;
        if (!comp || this._written[key] === on || !this._writable(name)) {
            return;
        }
        this._written[key] = on;
        Promise.resolve(comp.setProperty('Enabled', on ? 1 : 0, 'UInt'))
            .catch((err) => logger.warn(`enabled ${name} failed: ${err && err.message}`));
    }

    /* A label: shown with its text, hidden when there is none. */
    _text(name, text) {
        if (text) {
            this._set(name, 'Text', text, 'Text');
        }
        this._show(name, !!text);
    }

    _render() {
        // the drawn keyboard's page left: what it was opened for gets nothing
        if (this._typing && !(this._drawnUi() && this._drawn.stack.indexOf(this._typing.page) >= 0)) {
            this._typed(null);
        }
        if (!this._visible || this._shutdownPromise) {
            return;
        }
        const st = this._st;
        const connected = this._connected && !!st;
        const web = connected && st.web && typeof st.web === 'object' ? st.web : null;
        if (this._drawnUi()) {
            if ((!this._source(this._sourceId) && this._connected) || this._removalRefused) {
                this._leaveRemovedSource();
            }
            this._leavePick();
            this._showPick();
            this._closeDoneLogin(this._loginState(connected ? st.login : null));
            this._pollWebUrl(!!(web && web.enabled && this._pageShown('phone', isPage('phone'))));
            this._drawn.refresh();
            return;
        }
        // nothing to write before the start screen's starting values are in
        if (!this._writable(C.status)) {
            return;
        }
        this._set(C.status, 'Text', connected ? statusLine(st, true, true, this._restartNote) : statusLine(null, false, !!readSecret(), this._restartNote), 'Text');
        const checking = connected && st.catalog.checking;
        this._set(C.check, 'Text', checking ? tr("Checking") : tr("Check for updates"), 'Text');
        this._enable(C.check, !checking);
        // the first item that takes the focus: the start screen opens on it
        this._show(C.safeModeOff, connected && !!st.safeMode && !st.busy);

        const busy = connected ? st.busy : null;
        const busyRow = busy && st.components.find((c) => c.id === busy.id);
        if (busyRow) {
            const done = busy.phase === 'download' ? percent(busy) / 100 : 1;
            this._set(C.progress, 'TextLeft', `${tr(PHASE[busy.phase] || 'Installing')} ${busyRow.title}`, 'Text');
            this._set(C.progress, 'TextRight', busy.phase === 'download' ? `${percent(busy)}%` : '', 'Text');
            this._set(C.progress, 'Progress', done, 'Float');
        }
        this._show(C.progress, !!busyRow);
        // Restart head unit and its confirm step's Restart: greyed out while an install runs or waits
        const restart = { connected: this._connected, st };
        this._show(C.restart, restartShown(restart));
        this._enable(C.restart, canRestart(restart));
        this._enable(C.restartConfirm, canRestart(restart));

        KINDS.forEach((kind) => {
            const rows = connected ? withSources(st.components.filter(listed), st.sources).filter((c) => c.kind === kind) : [];
            const offered = connected ? withSources(offersOf(st), st.sources).filter((o) => o.kind === kind) : [];
            this._stateRow(LISTS[kind].nav, tr(LISTS[kind].label), groupState(rows, busy));
            this._show(LISTS[kind].nav, connected);
            const note = this._actionNote;
            this._renderList(LISTS[kind].list, rows.map((r) => [r.title,
                note && note.id === r.id && rowAction(r, busy) === 'remove' ? actionRefusal(note, st.components) : rowState(r, busy)])
                .concat(offered.map((o) => [o.title, offerTag(o)])));
            this._rows[kind] = rows.map((r) => r.id).concat(offered.map((o) => `${OFFER_ROW}${o.source}\0${o.id}`));
        });
        const removingComponent = this._component(this._removeId);
        // a queued install (iDrive 8) has no installed version
        this._text(C.removeName, removingComponent ? [removingComponent.title, removingComponent.installed].filter(Boolean).join(' ') : '');
        const removeTools = this._removeTools();
        this._text(C.removeTools, removeTools.length ? tr("Tools only it uses: {0}", removeTools.map((t) => `${t.title} ${t.installed}`).join(', ')) : '');
        this._show(C.removeAll, removeTools.length > 0);

        // an updater that reports no sources or web hides Sources and Phone access
        const sources = connected && Array.isArray(st.sources) ? st.sources : null;
        if (sources) {
            this._stateRow(C.navSources, tr("Sources"), sourcesState(sources));
        }
        this._show(C.navSources, !!sources);
        if (web) {
            this._stateRow(C.navPhone, tr("Phone access"), phoneState(web));
        }
        this._show(C.navPhone, !!web);
        this._renderList(C.sourceList, (sources || []).map((s) => [sourceLabel(s), sourceState(s)]));
        this._rows.source = (sources || []).map((s) => s.id);
        this._text(C.sourcesStatus, this._sourcesNote);
        this._show(C.sourceAdd, !!sources);
        this._show(C.sourcePhone, !!web);
        // an updater that reports no tokens hides Accounts
        const tokens = connected && Array.isArray(st.tokens) ? st.tokens : null;
        if (tokens) {
            this._stateRow(C.sourceAccounts, tr("Accounts"), accountsState(tokens));
        }
        this._show(C.sourceAccounts, !!tokens);
        this._renderList(C.accountList, (tokens || []).map((t) => [tokenLabel(t), tokenState(t)]));
        // Sign in with GitHub only with the updater's GitHub App (state.signin)
        this._show(C.accountSignIn, connected && st.signin === true);
        this._show(C.accountAddToken, !!tokens);
        this._text(C.accountsStatus, this._accountsNote.text);
        this._rows.token = (tokens || []).map((t) => t.id);
        const removing = this._token(this._tokenId);
        this._text(C.accountName, removing ? tokenLabel(removing) : '');
        this._text(C.accountSources, removing ? tokenSources(removing, sources) : '');
        this._renderSource(this._source(this._sourceId));
        this._renderOffer(connected ? offersOf(st) : null);
        this._renderPick();
        this._renderLogin(connected ? st.login : null);
        this._renderPhone(web);
        this._renderUplink();
    }

    /* Wi-Fi and the preferred connection, while the uplink reports its Wi-Fi;
     * without the uplink's state (it restarts) their pages wait. */
    _renderUplink() {
        const m = { connected: this._connected, st: this._st, uplinkNote: this._uplinkNote && this._uplinkNote.text };
        const w = wifiOf(m);
        const u = w ? this._st.uplink : null;
        const onOff = (on) => (on ? tr("On") : tr("Off"));
        if (w) {
            this._stateRow(C.navWifi, 'Wi-Fi', wifiLine(w).short);
            this._stateRow(C.navPrefer, tr("Preferred connection"), groupLabel(u.preferred || ''));
            this._stateRow(C.wifiPower, tr("Use Wi-Fi"), onOff(w.enabled));
        }
        m.dnsNote = this._dnsNote;
        const dns = dnsOf(m);
        this._show(C.navDNS, !!dns);
        if (dns) this._stateRow(C.navDNS, 'DNS', dnsLabel(dns));
        const page = dnsView(m);
        this._text(C.dnsStatus, page.status.text);
        this._renderList(C.dnsList, page.rows.items.map((row) => [row.title, row.sub || (row.right && row.right.startsWith('chip:') ? tr("In use") : '')]));
        this._rows.dns = page.rows.items.map((row) => row.act);
        this._show(C.navWifi, !!w);
        this._show(C.navPrefer, !!w);
        this._show(C.wifiPower, !!w);
        this._text(C.wifiStatus, w ? wifiLine(w).text : tr("Waiting"));
        this._text(C.wifiNote, String(m.uplinkNote || (w && (w.error || bandNote(w))) || ''));
        const on = !!w && w.enabled;
        const five = on && typeof w.allow5ghz === 'boolean';
        if (five) {
            this._stateRow(C.wifi5, tr("Allow 5 GHz"), onOff(w.allow5ghz));
        }
        this._show(C.wifi5, five);
        const scanning = on && scanningOf(w);
        this._set(C.wifiScan, 'Text', scanning ? tr("Scanning") : tr("Scan"), 'Text');
        this._show(C.wifiScan, on && w.link !== 'unavailable' && w.link !== 'failed');
        this._enable(C.wifiScan, !scanning);
        const nets = w ? wifiNets(w) : [];
        this._renderList(C.wifiList, nets.map((n) => [n.ssid, netLine(w, n).short]));
        this._rows.wifi = nets.map((n) => n.ssid);

        this._text(C.preferStatus, u ? preferStatus(m) : tr("Waiting"));
        const using = groupInUse(m);
        const groups = u ? GROUPS : [];
        this._renderList(C.preferList, groups.map(([group, label]) => [tr(label),
            [group === (u.preferred || '') && tr("Preferred"), group && group === using && tr("In use")].filter(Boolean).join(' · ')]));
        this._rows.prefer = groups.map((g) => g[0]);
        const usbPhone = !!u && typeof u.usbPhone === 'boolean';
        if (usbPhone) {
            this._stateRow(C.preferUsbPhone, tr("Phone over USB"), onOff(u.usbPhone));
        }
        this._show(C.preferUsbPhone, usbPhone);
    }

    /* A row's name and state: iDrive 8's rows show a few characters of the
     * second column, and a list's only in its first row, so there the state
     * follows the name. */
    _cols(name, state) {
        return this._hmi === 'ID8' ? [[name, state].filter(Boolean).join(' · '), ''] : [name, state];
    }

    /* A row of its own with its label and state (_cols); on iDrive 7 the
     * label is its own. */
    _stateRow(name, label, state) {
        const [first, second] = this._cols(label, state);
        if (this._hmi === 'ID8') {
            this._set(name, 'Text1stCol', first, 'Text');
        }
        this._set(name, 'Text2ndCol', second, 'Text');
    }

    /* A row of its own whose name changes too (a source's, an offer's). */
    _pair(name, label, state) {
        const [first, second] = this._cols(label, state);
        this._set(name, 'Text1stCol', first, 'Text');
        this._set(name, 'Text2ndCol', second, 'Text');
    }

    _renderSource(src) {
        const actions = src ? sourceActions(src) : {};
        if ((!src && this._connected) || this._removalRefused) {
            this._leaveRemovedSource();
        }
        if (src) {
            this._pair(C.srcStatus, sourceLabel(src), sourceState(src));
            this._stateRow(C.srcChannel, tr("Channel"), sourceChannel(src));
            this._stateRow(C.srcAccount, tr("Account"), sourceAccount(src));
            this._stateRow(C.srcComponents, tr("Components"), typeof src.components === 'number' ? String(src.components) : '');
        }
        this._show(C.srcStatus, !!src);
        this._show(C.srcChannel, !!(src && sourceChannel(src)));
        this._show(C.srcAccount, !!(src && sourceAccount(src)));
        this._show(C.srcComponents, !!src);
        this._text(C.srcError, src && src.error ? String(src.error) : '');
        this._show(C.srcRemove, !!actions.remove);
        // a private repo no account reaches after a sign-in: the GitHub App's install page
        const app = src && src.status === 'auth-needed' && this._st && this._st.signinApp;
        const signedIn = Array.isArray(this._st && this._st.tokens) && this._st.tokens.some((t) => !t.rejected);
        const installUrl = app && signedIn && app.installUrl ? String(app.installUrl) : '';
        this._show(C.srcAppLabel, !!installUrl);
        this._text(C.srcAppUrl, installUrl);
        this._showQr('app', C.srcAppQr, installUrl, '');
        const codes = src && Array.isArray(src.codes) ? src.codes : null;
        this._renderList(C.srcCodeList, (codes || []).map((c) => [codeLabel(c), codeState(c)]));
        this._rows.code = (codes || []).map((c) => c.id);
        this._text(C.srcCodeNote, codes && this._codeNote && this._codeNote.source === src.id ? this._codeNote.text : '');
        this._show(C.srcAddCode, !!codes);
        const code = codes && codes.find((c) => c.id === this._codeId);
        this._text(C.codeName, code ? `${codeLabel(code)} · ${sourceLabel(src)}` : '');
    }

    /* The offer's widget page: its source's offer, else another source's of
     * its id (the page then belongs to that one). With none left it closes
     * back to the list it was opened from, where a component of its id is. */
    _renderOffer(offers) {
        const o = offers && this._offer && offerFor(offers, this._offer);
        if (o && o.source !== this._offer.source) {
            this._offer = { source: o.source, id: o.id };
        }
        if (offers && this._offer && !o && this._visibleStates.has(S.offer)) {
            this._visibleStates.delete(S.offer);
            this._closeState(S.offer);
        }
        const src = o && this._source(o.source);
        if (o) {
            this._pair(C.offerName, o.title, o.status || tr("Not owned"));
        }
        this._show(C.offerName, !!o);
        this._show(C.offerCode, !!(src && !o.status && Array.isArray(src.codes)));
        // an offer with a status shows only that status
        const buyUrl = o && !o.status && o.buyUrl ? o.buyUrl : '';
        this._show(C.offerQrLabel, !!buyUrl);
        this._text(C.offerNote, o && this._codeNote && this._codeNote.source === o.source ? this._codeNote.text : '');
        this._showQr('offer', C.offerQr, buyUrl, '');
        this._text(C.offerDesc, o && o.description ? o.description : '');
    }

    _renderPick() {
        const pick = this._pick;
        const probe = pick ? pick.probe : null;
        const options = pickOptions(probe, pick && pick.branches);
        if (pick && pick.branches) {
            options.unshift({ label: tr("Cancel"), sub: '', channel: 'cancel' });
        }
        const auth = !!probe && probe.status === 'auth-needed';
        const status = auth && pick.tokenNote && this._accountsNote.text ? this._accountsNote.text : probeStatus(probe);
        this._text(C.pickStatus, pick ? [(probe && probe.name) || pick.repo, status].filter(Boolean).join(': ') : '');
        this._renderList(C.pickList, options.map((o) => [o.label, o.sub]));
        this._rows.pick = options.map((o) => o.channel);
        this._show(C.pickSignIn, auth && this._connected && !!this._st && this._st.signin === true);
        this._show(C.pickAddToken, auth && this._connected);
        this._show(C.pickRetry, !!probe && probe.status !== 'ok' && !auth);
        this._leavePick();
        this._showPick();
    }

    _loginState(reported) {
        if (this._login.waiting && reported && reported.status === 'pending') {
            this._login.waiting = false;
        }
        return this._login.waiting ? null : reported;
    }

    _closeDoneLogin(login) {
        if (login && login.status === 'done' && this._pageShown('login', isPage('login'))) {
            this._visibleStates.delete(S.login);
            this._closePage('login', isPage('login'));
        }
    }

    /* The sign-in page; it closes itself once the sign-in it started is
     * done. A login the updater reports before it has taken the new one up
     * is an earlier one. */
    _renderLogin(reported) {
        const login = this._loginState(reported);
        const code = loginCode(login);
        this._set(C.loginStatus, 'Text', loginStatus(login, this._login.refusal), 'Text');
        this._text(C.loginCode, code);
        this._text(C.loginUrl, code ? login.url : '');
        this._showQr('login', C.loginQr, code ? login.url : '', code);
        this._closeDoneLogin(login);
    }

    _renderPhone(web) {
        const address = web ? phoneAddress(web, web.enabled ? readFile(WEB_URL_FILE) : '') : { qr: '', text: '' };
        if (web) {
            this._stateRow(C.phoneToggle, tr("Phone access"), phoneState(web));
        }
        this._text(C.phoneUrl, address.text);
        this._text(C.phoneError, web && web.error ? String(web.error) : '');
        this._showQr('phone', C.phoneQr, address.qr, '');
        this._pollWebUrl(!!(web && web.enabled && this._pageShown('phone', isPage('phone'))));
    }

    /* The updater writes web-url after it reports the page on, and again
     * when the page's address changes, with no state change of its own: so
     * while Phone access is open and on, the page is drawn again each
     * WEB_URL_POLL_MS. */
    _pollWebUrl(on) {
        if (on && !this._webUrlTimer) {
            this._webUrlTimer = setInterval(() => this._render(), WEB_URL_POLL_MS);
        } else if (!on && this._webUrlTimer) {
            clearInterval(this._webUrlTimer);
            this._webUrlTimer = null;
        }
    }

    /* A list's row count follows its rows ([name, state], in the columns
     * _cols gives). A cell written to a row past the count makes the SDK
     * grow the list to that row, which would undo a larger count still being
     * set; so cells wait until the count is set. */
    _renderList(name, rows) {
        const comp = this._components[name];
        this._show(name, rows.length > 0);
        if (!comp || this._sizing[name] || !this._writable(name)) {
            return;
        }
        const countKey = `${name}.rows`;
        if (this._written[countKey] !== rows.length) {
            Object.keys(this._written).filter((k) => k.indexOf(`${name}.`) === 0)
                .forEach((k) => delete this._written[k]);
            this._written[countKey] = rows.length;
            this._sizing[name] = true;
            Promise.resolve(comp.setRowCount(rows.length))
                .catch((err) => logger.warn(`row count ${name} failed: ${err && err.message}`))
                .then(() => {
                    this._sizing[name] = false;
                    this._render();
                });
            return;
        }
        rows.forEach((r, i) => {
            const [first, second] = this._cols(r[0], r[1]);
            this._set(name, 'Text1stCol', first, 'Text', i);
            this._set(name, 'Text2ndCol', second, 'Text', i);
        });
    }

    /* Shows text's QR code (with a caption) on a picture component, written
     * as a new file per text; hidden and its file retired without text. The
     * text may hold an access token: it never goes into a log line. */
    _showQr(slot, name, text, caption) {
        const q = this._qr[slot];
        const comp = this._components[name];
        const rhmi = this.rhmiApplication;
        const key = text ? `${text}\n${caption}` : '';
        this._show(name, !!text);
        if (q.key === key || !comp || !rhmi || !this._writable(name)) {
            return;
        }
        q.key = key;
        q.chain = q.chain.then(() => {
            const bundle = rhmi.getResourceBundle();
            const old = q.file;
            if (!text) {
                q.file = null;
                return old ? this._retireQr(bundle, old) : undefined;
            }
            const dir = qrDir();
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir);
            }
            fs.chmodSync(dir, 0o755);
            const r = qrPng(text, { caption });
            const file = path.join(dir, `${QR_PREFIX}${slot}_${Date.now()}.png`);
            fs.writeFileSync(file, r.png);
            fs.chmodSync(file, 0o644);
            return Promise.resolve(bundle.createResourceHandles([file]))
                .then(() => comp.setValue(0, 'Graphic', file, 'ResourceId'))
                .then(() => rhmi.flush())
                .then(() => {
                    q.file = file;
                    logger.info(`${slot} QR code ${r.width}x${r.height} px (${r.modules} modules)`);
                    return old ? this._retireQr(bundle, old) : undefined;
                }, (err) => this._retireQr(bundle, file).then(() => { throw err; }));
        }).catch((err) => {
            q.key = null;
            logger.warn(`${slot} QR code failed: ${err && err.message}`);
        });
    }

    _retireQr(bundle, file) {
        return Promise.resolve()
            .then(() => bundle.destroyResourceHandles([file]))
            .catch((err) => logger.warn(`QR handle ${path.basename(file)}: ${err && err.message}`))
            .then(() => {
                try { fs.unlinkSync(file); } catch (e) { /* gone already */ }
            });
    }

    _setVisible(visible) {
        if (this._shutdownPromise || this._visible === visible) {
            return;
        }
        this._visible = visible;
        clearTimeout(this._hideTimer);
        if (!visible) {
            this._entryOpen = null;
        }
        this._pollWebUrl(false);
        logger.info(`screen ${visible ? 'visible' : 'hidden'}`);
        if (visible) {
            this._render();
            if (this._connected) {
                // opening the Store is a good moment to look at the sources (the updater keeps the deploy tool's last word)
                this._send({ op: 'check', open: true });
            }
        }
        if (!this._initialized || !this._appStatusService) {
            return;
        }
        const reports = visible ?
            [this.registerActive(), this.registerHmiVisible()] :
            [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((report) => Promise.resolve(report).catch((err) =>
            logger.warn(`app status report failed: ${err && err.message}`)));
    }

    _handleShutdown(reason) {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }
        logger.info(`store shutting down (${reason})`);
        clearTimeout(this._hideTimer);
        clearTimeout(this._tokenAdding && this._tokenAdding.timer);
        clearTimeout(this._awayTimer);
        this._endPick();
        this._pollWebUrl(false);
        this._client.close();
        this._drawn.close();
        this._shutdownPromise = Promise.resolve()
            .then(() => this.destroyBundles().catch((err) =>
                logger.info(`destroyBundles: ${err && err.message}`)))
            .then(() => removeStaleQr())
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

const app = new Store();
app.start().catch((err) => {
    /* Stays resident so the manager can stop or restart it. */
    logger.error(`store failed to start: ${err && err.message}`);
});
