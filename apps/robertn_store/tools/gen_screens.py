#!/usr/bin/env python3
"""Writes src/am_screens.js from IterioDev's App Manager 2 screens.json
(mgu-app-store apps/oap-appmanager/renderer/screens.json): his store, app,
restart (as confirm), installed, usb and settings screens with the Store's
labels, and the Store's own pages in the same frame (type: his Add
repository page's text box and keyboard under a title; wifi: his App
Manager 2.0.6's Wi-Fi page; prefer: the uplink's preferred connection;
proxy: the proxy downloads go through; stats: the usage statistics switch;
offer: an app a source lists without a download).

    python3 tools/gen_screens.py <screens.json> src/am_screens.js <mgu-app-store commit>
"""
import json, copy, sys
src, out, commit = sys.argv[1], sys.argv[2], sys.argv[3]
d = json.load(open(src))
S = {s['name']: s for s in d['screens']}
def comp(name, gpu, x, y, w, h, opts, onTap=None):
    c = {'name': name, 'rtype': 'gpu', 'gpu': gpu, 'x': x, 'y': y, 'w': w, 'h': h, 'opts': opts}
    if onTap: c['onTap'] = onTap
    return c
def get(st, n): return next(c for c in st['components'] if c['name'] == n)
def drop(st, *names): st['components'] = [c for c in st['components'] if c['name'] not in names]
NAV = copy.deepcopy(get(S['store'], 'nav'))
NAV['opts']['items'] = 'Store, grid\nInstalled, check\nUSB, usb\nSettings, gear'
def base(name):
    return {'kind': 'gpu', 'name': name, 'theme': S['store']['theme'], 'bg': S['store']['bg'], 'components': [copy.deepcopy(NAV)]}
def text(name, x, y, w, h, t, size, font='label', color='text', align='left', wrap=False):
    o = {'text': t, 'size': size, 'font': font, 'align': align, 'color': color}
    if wrap: o['wrap'] = True
    return comp(name, 'text', x, y, w, h, o)
BACK = copy.deepcopy(get(S['app'], 'back'))
screens = []
# Restart now, Update all's button beside it while a restart waits; shown, it moves shift
def restart_now(st, before, x, y, h, shift):
    i = next(k for k, c in enumerate(st['components']) if c['name'] == before)
    st['components'].insert(i, comp('restartNow', 'vbutton', x, y, 540, h, {'text': 'Restart now', 'vicon': 'refresh', 'style': 'primary',
        'size': 34, 'color': '#3d9bff', 'hidden': True, 'shift': shift}, 'event:restartNow'))
# store: his, filter Apps / Tools
st = copy.deepcopy(S['store']); get(st, 'filter')['opts']['items'] = 'All,Apps,Tools'
restart_now(st, 'filter', 936, 134, 84, {})
# Leave safe mode in Restart now's place (store_ui.js safeModeOff)
i = next(k for k, c in enumerate(st['components']) if c['name'] == 'filter')
st['components'].insert(i, comp('safeModeOff', 'vbutton', 936, 134, 540, 84, {'text': 'Leave safe mode', 'vicon': 'unlock', 'style': 'primary',
    'size': 34, 'color': '#3d9bff', 'hidden': True}, 'event:safeModeOff'))
i = st['components'].index(get(st, 'online'))
st['components'].insert(i, comp('sourceFilter', 'vbutton', 2293, 130, 126, 111,
    {'text': '', 'style': 'funnel', 'size': 56}, 'event:sourceFilter'))
get(st, 'online').update({'x': 2430, 'w': 410})
get(st, 'online')['opts']['fit'] = True
screens.append(st)
# app: his, and under the description what an installed tool says is wrong
st = copy.deepcopy(S['app']); get(st, 'desc')['h'] = 250
st['components'].append(text('problem', 480, 730, 1560, 90, '', 36, 'label', '#ffb020', wrap=True)); screens.append(st)
# confirm: his restart sheet, for every confirm step, its line wrapped over two; under it Remove all, shown while an app's removal may take tools along
st = copy.deepcopy(S['restart']); st['name'] = 'confirm'
get(st, 'title')['y'] = 290
get(st, 'text').update({'y': 362, 'h': 90}); get(st, 'text')['opts']['wrap'] = True
i = next(k for k, c in enumerate(st['components']) if c['name'] == 'text')
st['components'].insert(i + 1, comp('also', 'vbutton', 1150, 466, 1190, 80, {'text': 'Remove all', 'vicon': 'trash', 'style': 'outline',
    'size': 32, 'hidden': True}, 'event:also'))
screens.append(st)
# installed: his, tools for system services
st = copy.deepcopy(S['installed']); get(st, 'svcLabel')['opts']['text'] = 'HEAD-UNIT TOOLS'
restart_now(st, 'appsLabel', 2300, 140, 100, {'updateAll': [-564, 0], 'subtitle': [0, -70]}); screens.append(st)
st = copy.deepcopy(S['usb']); get(st, 'title')['opts']['text'] = 'USB'; screens.append(st)
# settings: sources on the left, access and the head unit on the right
st = copy.deepcopy(S['settings'])
get(st, 'reposLabel')['opts']['text'] = 'SOURCES'
get(st, 'addRepo')['opts']['text'] = 'Add source'
get(st, 'connLabel')['opts']['text'] = 'ACCESS'
drop(st, 'tetherIcon', 'tetherName', 'tetherState', 'tether', 'checkNow', 'lastCheck', 'versions', 'subtitle')
st['components'] += [
    comp('access', 'appList', 1880, 412, 920, 360, {'items': [], 'rowH': 120, 'fit': True}),
    # the head unit on ACCESS's line after its longest translation, the versions above
    text('unit', 2293, 374, 507, 30, '', 22, 'bold', align='right'),
    text('versions', 1880, 341, 920, 28, '', 22, 'label', 'dim', align='right'),
    comp('checkNow', 'vbutton', 1880, 764, 440, 56, {'text': 'Check now', 'vicon': 'refresh', 'style': 'outline', 'size': 26}, 'event:checkNow'),
    comp('restart', 'vbutton', 2340, 764, 460, 56, {'text': 'Restart head unit', 'vicon': 'refresh', 'style': 'outline', 'size': 26}, 'event:restart'),
    text('note', 480, 227, 1300, 43, '', 34, 'label', '#ffb020'),
]
get(st, 'connPanel').update({'y': 336, 'h': 494})
screens.append(st)
# a source's page: the app page's frame
st = base('source')
st['components'] += [copy.deepcopy(BACK),
    comp('icon', 'appIcon', 630, 150, 220, 220, {'vicon': 'lock', 'kind': 'service', 'colors': '#3a4352,#232a35'}),
    text('name', 900, 161, 1200, 110, '', 80, 'bold'),
    text('state', 904, 262, 1100, 50, '', 40, 'label', 'dim'),
    comp('facts', 'chips', 900, 340, 1180, 68, {'items': []}),
    text('desc', 480, 470, 1560, 300, '', 40, 'label', '#ffb020', wrap=True),
    comp('panel', 'rect', 2100, 136, 740, 700, {'color': 'panelTop', 'radius': 28}),
    text('appLabel', 2140, 180, 660, 48, 'Install on GitHub', 38, 'bold'),
    comp('appQr', 'qr', 2240, 250, 460, 460, {'text': ''}),
    text('appUrl', 2140, 730, 660, 36, '', 26, 'label', 'dim'),
    # an https source's codes, in the panel; Add licence code under them
    comp('codes', 'appList', 2120, 160, 700, 480, {'items': [], 'rowH': 120, 'empty': ''}),
    text('codeNote', 2140, 652, 660, 60, '', 30, 'label', '#ffb020', wrap=True),
    comp('addCode', 'vbutton', 2140, 724, 660, 96, {'text': 'Add licence code', 'vicon': 'plus', 'style': 'outline', 'hidden': True}, 'event:addCode'),
    comp('remove', 'vbutton', 480, 720, 520, 106, {'text': 'Remove', 'vicon': 'trash', 'style': 'outline'}, 'event:remove'),
]
screens.append(st)
# an offer: an app a source lists without a download; Scan to buy over its buyUrl's QR code, and Enter licence code, in the panel
st = base('offer')
st['components'] += [copy.deepcopy(BACK),
    comp('icon', 'appIcon', 630, 150, 300, 300, {'vicon': '', 'colors': '#3a4352,#232a35'}),
    text('name', 1000, 161, 1060, 120, '', 96, 'bold'),
    text('author', 1004, 272, 1060, 50, '', 40, 'label', 'dim'),
    comp('facts', 'chips', 1000, 352, 1060, 68, {'items': []}),
    text('desc', 480, 470, 1560, 250, '', 40, 'label', 'text', wrap=True),
    comp('panel', 'rect', 2100, 136, 740, 700, {'color': 'panelTop', 'radius': 28}),
    text('qrLabel', 2140, 152, 660, 48, '', 36, 'bold', align='center'),
    comp('qr', 'qr', 2260, 210, 420, 420, {'text': ''}),
    text('note', 2140, 646, 660, 60, '', 30, 'label', '#ffb020', wrap=True),
    comp('code', 'vbutton', 2140, 714, 660, 106, {'text': 'Enter licence code', 'vicon': 'plus', 'style': 'primary', 'color': '#3d9bff'}, 'event:code'),
    # its status where an app page shows its install's progress label, up to three lines
    text('status', 2140, 560, 660, 128, '', 34, 'label', 'text', wrap=True),
]
screens.append(st)
# accounts
st = base('accounts')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1200, 90, 'Accounts', 72, 'bold'),
    text('status', 610, 227, 1600, 43, '', 34, 'label', 'dim'),
    comp('list', 'appList', 610, 292, 1500, 400, {'items': [], 'rowH': 120, 'empty': 'None'}),
    comp('signIn', 'vbutton', 610, 724, 760, 106, {'text': 'Sign in with GitHub', 'vicon': 'plus', 'style': 'primary', 'color': '#3d9bff'}, 'event:signIn'),
    comp('addToken', 'vbutton', 1400, 724, 560, 106, {'text': 'Add token', 'vicon': 'plus', 'style': 'outline'}, 'event:addToken'),
]
screens.append(st)
# a GitHub repo being added: what it has to add it on
st = base('pick')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, '', 72, 'bold'),
    text('status', 610, 227, 1600, 43, '', 34, 'label', 'dim'),
    comp('list', 'appList', 610, 292, 1500, 400, {'items': [], 'rowH': 120, 'empty': ''}),
    comp('signIn', 'vbutton', 610, 724, 760, 106, {'text': 'Sign in with GitHub', 'vicon': 'plus', 'style': 'primary', 'color': '#3d9bff'}, 'event:signIn'),
    comp('addToken', 'vbutton', 1400, 724, 560, 106, {'text': 'Add token', 'vicon': 'plus', 'style': 'outline'}, 'event:addToken'),
    comp('retry', 'vbutton', 610, 724, 560, 106, {'text': 'Try again', 'vicon': 'refresh', 'style': 'outline'}, 'event:retry'),
]
screens.append(st)
# GitHub sign-in
st = base('login')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, 'Sign in with GitHub', 72, 'bold'),
    comp('qr', 'qr', 610, 290, 520, 520, {'text': ''}),
    text('code', 1220, 330, 1400, 140, '', 120, 'bold'),
    text('url', 1224, 500, 1400, 50, '', 40, 'label', 'dim'),
    text('status', 1224, 580, 1400, 50, '', 38, 'label', 'dim'),
    comp('cancel', 'vbutton', 1220, 700, 520, 106, {'text': 'Cancel', 'style': 'outline'}, 'event:cancel'),
]
screens.append(st)
# Phone access
st = base('phone')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1200, 90, 'Phone access', 72, 'bold'),
    comp('toggleRow', 'appList', 610, 292, 1100, 120, {'items': [], 'rowH': 120}),
    text('url', 610, 450, 1100, 200, '', 34, 'label', 'dim', wrap=True),
    text('error', 610, 680, 1100, 120, '', 34, 'label', '#ffb020', wrap=True),
    comp('qr', 'qr', 1900, 220, 600, 600, {'text': ''}),
]
screens.append(st)
# text typed on the drawn keyboard: his Add repository page's text box and keyboard under a title
field = copy.deepcopy(get(S['addrepo'], 'url')); field.pop('onTap')
field.update({'name': 'field', 'x': 480, 'y': 258, 'w': 2360})
keys = copy.deepcopy(get(S['addrepo'], 'keyboard')); keys.update({'y': 372, 'h': 462})
st = base('type')
st['components'] += [copy.deepcopy(BACK), text('title', 610, 138, 2200, 90, '', 72, 'bold'), field, keys]
screens.append(st)
# Wi-Fi (IterioDev App Manager 2.0.6's Wi-Fi page): the networks on the left, the state and its buttons in the panel
st = base('wifi')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 800, 90, 'Wi-Fi', 72, 'bold'),
    text('subtitle', 610, 227, 1400, 43, '', 34, 'label', 'dim'),
    comp('networks', 'appList', 480, 292, 1560, 540, {'items': [], 'rowH': 108, 'empty': ''}),
    comp('panel', 'rect', 2100, 136, 740, 700, {'color': 'panelTop', 'radius': 28}),
    comp('icon', 'appIcon', 2140, 176, 120, 120, {'vicon': 'wifi', 'kind': 'service', 'colors': '#7a808a,#3a3f47'}),
    text('state', 2290, 192, 510, 48, '', 38, 'bold'),
    text('info', 2290, 248, 510, 40, '', 30, 'label', 'dim'),
    text('note', 2140, 336, 660, 130, '', 32, 'label', '#ffb020', wrap=True),
    comp('power', 'vbutton', 2140, 496, 660, 96, {'text': '', 'vicon': 'wifi', 'style': 'outline'}, 'event:power'),
    comp('scan', 'vbutton', 2140, 608, 660, 96, {'text': 'Scan', 'vicon': 'refresh', 'style': 'outline'}, 'event:scan'),
]
screens.append(st)
# the uplink's preferred connection
st = base('prefer')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, 'Preferred connection', 72, 'bold'),
    text('status', 610, 227, 1600, 43, '', 34, 'label', 'dim'),
    comp('list', 'appList', 610, 292, 1500, 432, {'items': [], 'rowH': 108, 'empty': ''}),
    comp('usbPhone', 'appList', 610, 732, 1500, 108, {'items': [], 'rowH': 108, 'empty': ''}),
]
screens.append(st)
st = base('dns')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, 'DNS', 72, 'bold'),
    text('status', 940, 170, 1700, 48, '', 34, 'label', 'dim'),
    comp('rows', 'appList', 610, 244, 1500, 600, {'items': [], 'rowH': 100, 'empty': ''}),
]
screens.append(st)
# the proxy downloads go through: on or off, and its address
st = base('proxy')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, 'Proxy', 72, 'bold'),
    comp('rows', 'appList', 610, 292, 1500, 240, {'items': [], 'rowH': 120, 'empty': ''}),
    text('error', 610, 570, 1500, 160, '', 34, 'label', '#ffb020', wrap=True),
]
screens.append(st)
# usage statistics: its switch, and what is sent
st = base('stats')
st['components'] += [copy.deepcopy(BACK),
    text('title', 610, 138, 1600, 90, 'Usage statistics', 72, 'bold'),
    comp('rows', 'appList', 610, 292, 1500, 120, {'items': [], 'rowH': 120, 'empty': ''}),
    text('about', 610, 450, 2100, 390, '', 32, 'label', 'text', wrap=True),
]
screens.append(st)
st = base('storage')
st['components'] += [copy.deepcopy(BACK), text('title', 610, 138, 1600, 90, 'Storage', 72, 'bold')]
for i, (name, label) in enumerate([('available', 'Available'), ('used', 'Used'), ('reserved', 'Reserved'),
                                   ('files', 'Free file slots'), ('ids', 'Free app IDs'), ('held', 'Unregistered IDs')]):
    x, y = 610 + (i % 3) * 720, 302 + (i // 3) * 268
    st['components'] += [text(name + 'Label', x, y, 700, 60, label, 40, 'label', 'dim'),
                         text(name, x, y + 68, 700, 102, '', 72, 'bold')]
screens.append(st)
body = json.dumps({'design': d['design'], 'screens': screens}, indent=1)
open(out, 'w').write("""'use strict';
/**
 * The Store's renderer screens, in iDrive 8 design pixels (2880 x 960; the
 * Store scales them into iDrive 8's box, src/store_compact.js lays the same
 * screens out for iDrive 7's). store,
 * app, confirm (the sheet), installed, usb and settings are IterioDev's App
 * Manager 2 screens (mgu-app-store apps/oap-appmanager/renderer/screens.json
 * @ %s, the HMI UI builder's export of projects/app-manager.json) with the Store's labels; source, offer, pick, accounts, login, phone,
 * type (his Add repository page's text box and keyboard), wifi (his App Manager 2.0.6's Wi-Fi page), prefer, proxy, stats and storage are the Store's
 * own in the same frame. Each element is drawn by am_gpu.js; src/store_ui.js gives their values.
 */
module.exports = %s;
""" % (commit[:7], body))
