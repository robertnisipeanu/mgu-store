# robertn_store

The Store: every app and head-unit tool of every source, each with its
state, the progress of the running install, the sources, the phone page
and the uplink's Wi-Fi.
It is the screen of [mgu-updater](../../native/mgu-updater/README.md),
which does all the work; the app shows the state the updater streams over
its socket and sends it requests: check, install and reboot, and the
privileged ones (uninstall, source-add, source-probe, source-edit, source-remove, token-add, token-remove,
login-start, login-cancel, code-add, code-remove, web, dns-set, dns-test, proxy-set, logs-save, and uplink-prefer, wifi-enable, wifi-5ghz, wifi-scan, wifi-connect,
wifi-forget, which the updater relays to [mgu-uplink](../../native/mgu-uplink/README.md)),
which carry the secret the updater leaves in the app's data folder
(`data/updater-secret`, read again for every request). It is for iDrive 7
and iDrive 8 (`mguHmi`).

## Two sets of screens

**Drawn by [mgu-render](../../native/mgu-render/README.md)** while it runs
and speaks its own protocol (mgu-render/1), through its own socket (beside
any other renderer installed, which draws its own apps): IterioDev's App Manager 2
screens ([IterioDev/mgu-app-store](https://github.com/IterioDev/mgu-app-store)
`apps/oap-appmanager`: the screens, their widgets and the kit they are
drawn with, `src/am_*.js` and `src/kit_*.js`), fed from the updater's state
(`src/store_ui.js`). A side menu (Store, Installed with its update count,
Sources, Settings) beside:

- **Store**: All / Apps / Tools, Online / Offline / Checking, the status line
  (or the running install; an app whose title another listed app has is
  named with its source, `DOOM (cauliflowermossgrape)`), a grid of tiles: the package's picture when the
  updater names one (`components[].icon`, a PNG file), else a letter tile
  (round for a tool), its name, its author under it (the repo's owner,
  a catalog's host, a USB stick's label; `owner/repo` where another tile of the
  same name comes from the same author), its state (`Installed`, `Update 1.0.1`, `Downloading
  42 %`, `Waiting`, `Not for this head unit`, `Failed`, `Restart pending`, `Not working`,
  version and size) and a badge or progress ring. While a listed app or tool waits
  for a restart, **Restart now** sits left of the filters: Settings' confirm
  step, whose Restart is off while an install runs or waits. In the deploy
  tool's safe mode, while nothing installs, **Leave safe mode** takes that
  place. A component for another
  head unit only (the updater's `compat: "no"`) is listed only while
  installed, so it can be removed (on the widget screens too). A version
  not for this head unit is not counted as an update.
  With two or more non-USB sources, the funnel next to Tools opens a
  list of sources. Check any combination to filter the tiles and offers
  across All, Apps and Tools. The grid updates with each choice. Back
  or a tap outside closes the list. **All sources**, checking every
  source or clearing the last check shows everything. The badge counts
  selected sources. Installed, Sources, progress and updates are independent
  of the filter.
- **A component's page**: picture, name, author and source, Version, Commit, size, `Id
  <id>` (an app installed under another id than its source's), App
  or Tool, its head units and capability, the description; Installed and
  Available; the running phase (Downloading, Verifying, Building,
  Installing, Removing) with its progress; `Not installable` and why (a package of an id another source's app
  holds; installed, it shows as installed, with Remove and no update), `Not for this head unit` / `For
  iDrive 8` (that version is not offered), the failure in full (above the description), what is wrong with an installed component (the updater's `problem`: `In-page drawing unavailable: <reason>` from the renderer, `Not working: <reason>` for one that does not work until it is set up again after a firmware update), `Restart pending`; and what can be done:
  Install, Update to, Try again, Set up (a tool whose install step waits after a firmware update, the updater's `needsSetup`; its tile and row say `Needs setup`), Restart head unit, Undo update (where the updater offers the version before; a confirm step), Remove (a confirm step; for an app it lists the tools only that app uses, the updater's `requiredAlone`, with Remove all, which removes them too). A second renderer
  installs beside the first. On iDrive 8 an app install or removal is
  queued for the next start: its row shows `Restart pending`, as a tool
  pending a restart does.
- **Installed**: apps and head-unit tools, each with its version and
  author (as on Store), its update (a press on Update installs it) or state, Update all,
  and Restart now beside it (as on Store). The ones with something running or
  waiting (an install, update or removal, a queued one, an update, a failure,
  a restart pending) come first; while the focus is on a row, the rows and
  Restart now stay as they are.
- **Offers** (the updater's `offers`: apps a source lists without a
  download) are tiles on Store after the components, tagged `Not owned`,
  or `Pending` while the offer has a `status`.
  An offer's page has its picture, name, author and source, the
  description, the QR code of its `buyUrl` under `Scan to buy`, and
  **Enter licence code**, which takes a code in the speller (on iDrive
  8's drawn screens the keyboard page, showing its last four characters)
  and sends it to the offer's source (`code-add`). The line above the
  button says `Checking licence code`, `Licence code added` or `Add
  licence code failed: <the source's answer>`. An offer with a `status`
  (`Preparing build`: one the owner already has a code for) shows only
  that status, where an app page shows its install's progress; its
  `buyUrl` and Enter licence code show once the status is gone. A code that unlocks the app turns the page into the
  component's, with Install. An open offer page whose offer another
  source now gives shows that one, and one whose app a source lists turns
  into that app's page (the widget screens close it, back to its list).
- **Sources** opens each repository, catalog or USB source directly for
  its channel, account, codes, errors and removal options. The USB card
  stays visible while no stick is detected. Packages are on **Store**.
  **Add source** opens text entry. For GitHub, choose an available channel.
  **Branch** opens the branch list. **Find branch** filters by name.
  Press the query to clear it.
- **Settings** has Wi-Fi, Accounts, Phone access, Storage, Share usage
  statistics, System information, Save logs, Check now and Restart head unit.
  **Save logs** (with an updater that reports `savedLogs`) has the updater
  keep an archive of its logs on the unit (`logs-save`), which the phone
  page's Logs downloads; the row says `Saving`, `Logs saved` or `Failed: …`.
  **Network options** groups Preferred connection, DNS and Proxy.
  The available controls depend on what the updater and uplink report.

Confirm steps are a sheet over the page, Cancel first. BACK leaves a page.
The controller moves a focus ring over what a page has to press, and a
push presses it; a tilt moves the ring to the nearest item that way, and
left with nothing there closes the page. Touch in the box goes to the drawn
items; a drag scrolls a grid or list.

The screens are drawn at most 60 times a second into the renderer's box: embed (inside the page, iDrive 7 once the
template is loaded) or layer (over the page, on the app area). On iDrive 8
they are App Manager 2's design (2880 x 960) scaled into the box; on
iDrive 7 (a box under 700 px high) `src/store_compact.js` lays the same
screens out for the box itself at full size. Text is
Inter (SIL OFL, `src/LICENSE-Inter.txt`), baked by `tools/bake_fonts.py`
into atlases at most 1024 px wide (the renderer's limit). The app carries
base Inter. The required Store fonts tool supplies the language atlases
in `/var/opt/mgu-store-fonts/current/fonts`. If that tool is missing at
startup the drawn screens use English, so the owner can still install it.
The native widgets use the HMI's fonts. Nothing from the
HMI is drawn: icons are the kit's vector icons or package pictures.

**The HMI's own widgets** (below) whenever the renderer is not there, not
yet answering at start (1.5 s), or gone (the Store installs or updates it):
the Store moves to them at once and back once the renderer answers again,
and the tile opens whichever set is in use (`mapEntryState`). The HMI keeps
the entry state of the set left, so after such a switch BACK passes
through it once. iDrive 8 has its own widget layout
(`uiDescriptions/ID8`, `LT_State_Wide_List` with
`LT_Button_MediaEntry_1Row` rows) and no embed host states. Its rows show
only a few characters of a second column, so there a row's state follows
its name (`Apps · 1 update`, `DOOM (robertnisipeanu) · Installed 1.0.1`).

On iDrive 8 the deploy tool gives the Store the id its tile needs when it
installs it; the same package runs on iDrive 7.

## Languages

The Store is in the head unit's display language, every one the iDrive 7
and iDrive 8 HMI offers: English (UK, US), German, Dutch (also Flemish),
Danish, Swedish, Norwegian, Finnish, Polish, Czech, Slovak, Slovenian,
Hungarian, Romanian, French (France, Canada), Italian, Turkish, Spanish
(Spain, Latin America), Portuguese (Portugal, Brazil), Greek, Russian,
Ukrainian, Indonesian, Vietnamese, Japanese, Korean, Simplified Chinese
(also Cantonese simplified),
Traditional Chinese (also Cantonese traditional), Arabic, Hebrew and Thai.
The drawn screens cannot lay out Arabic, Hebrew (right to left, joined
letters) or Thai (stacked marks): in those three the tile and the widget
screens are translated and the drawn screens are English.

It reads `currentDisplayLanguage` of HMIContext (`HMI_CID`, iDrive 7) and
HMIContext2 (`1`, iDrive 8), the manifest's proxies, at start and follows
each change; a value it cannot read is English. Names, versions, sources,
accounts, SSIDs and the updater's errors are shown as they are. A
component's title and description are in the language when its catalog
entry has them (`texts`, `release/README.md`), else English.

The time in the status line (*checked*) is in the head unit's time zone,
as the HMI's clock shows it: the instrument cluster's display time
(`statusShowTimeDate` of KombiIF `1`, the manifest's proxy), read at start
and on each change.

A language is one file, `locales/<code>.json`: the HMI's languages it is
for (`CommonTypes.Language`), its RHMI text files (named as the oap-sdk
names those languages), the glyphs it is drawn with, and its words, each
keyed by the English (`{0}`, `{1}` stand for the values); `"drawn": false`
keeps the drawn screens English:

```json
{ "hmiLanguages": ["CHINESISCH_SIMPLE", "KANTONESISCH_SIMPLE"], "rhmiTexts": ["zh_CN", "zh_yue_Hans_CN"],
  "font": "chinese", "words": { "Update {0}": "更新 {0}" } }
```

`tools/build.js` writes them into the Store (`src/locales.js`, by
`tools/gen_locales.js`) and, by `tools/gen_rhmi.js`, the RHMI text files
(`rhmiData/variantGroups/Common/texts`): the widget screens' own words are
string ids, which the HMI shows in its language, the Store's tile name too.
`tools/test_i18n.js` checks a new language's words, placeholders, text
files and glyphs; `tools/test_fit.js` that no translation is cut on a drawn
screen where the English fits.

Inter has ASCII and `·…→–—°×` (`tools/bake_fonts.py`). Every other
language has a font of its own, used for text Inter cannot draw and
loaded the first time it is:

| `font` | Glyphs | Baked by |
|---|---|---|
| `latin`, `greek`, `cyrillic`, `vietnamese` | Inter with those letters, regular and semibold | `tools/bake_inter.py` |
| `chinese`, `chinese-tc`, `japanese`, `korean` | Noto Sans SC, TC, JP, KR (SIL OFL, `src/LICENSE-NotoSans*.txt`): the Store's words at 40 px, and the language's common characters for names and descriptions at 18 or 20 px | `tools/bake_cjk.py` |

## The widget screens

| Row (`LT_Button_1Row_2Col7030_2Text`) | Press |
|---|---|
| `DOOM` · `Update 1.0.1` | update to the catalog version |
| `Gauges` · `Update a1b2c3d` | update to a branch's new commit (same version, new revision) |
| `Display bridge demo` · `Install 1.0.0` | install |
| `Network driver` · `Install 0.2.0` | install (an optional component) |
| `Vehicle control` · `Installed 1.0.0` | nothing; *Remove?* when the updater marks it `uninstallable` (every app but the Store) |
| `DOOM` · `42%` / `Verifying` / `Building` / `Installing` / `Removing` | nothing (in progress) |
| `Extended dashboard` · `Waiting` | nothing (queued) |
| `Display bridge` · `Restart pending` | nothing (installed; active after the next reboot) |
| `Cluster render` · `Not working` | as an installed row: installed, but not working until it is set up again (the updater's `repair`), which the updater has its source do |
| `Cluster render` · `Needs setup` | set it up: its install step, which a firmware update left (the updater's `needsSetup`) |
| `Car Data` · `Restart pending` | an iDrive 8 app install queued for the next start (the updater's `nextStart: "install"`): *Remove?* when `uninstallable`, which drops it; a queued removal (`nextStart: "remove"`) offers nothing |
| `Car Data` · `Not for this head unit` | nothing (installed; the updater marks the new version `compat: "no"`); *Remove?* when `uninstallable` |
| `DOOM` · `Failed, retry` | try again (the status line names the error); a removal the last start failed to apply is removed again (*Remove?*); an install it failed to apply is installed again, and its page also has *Remove* (when `uninstallable`), which clears it |
| `Renderer` · `Install 0.2.0` | install it (beside another installed renderer) |
| `Radar` · `Not owned` (`Pending` with a status) | an offer: its page (`Radar` · `Not owned`, or · its status; Enter licence code, Scan to buy and the QR code of its buyUrl, none of them with a status; the description) |

Each row's name ends with its author, as on the Store's tiles: `DOOM (cauliflowermossgrape)`.

The start screen has a status line (`1 update, checked 14:02`, `Offline`,
`Checking for updates`, `Restarting`, the last error; `Restart head unit to
install apps` while the deploy tool holds app changes until the next start
(the updater's `mainappGuard`); `Restart head unit to show <app>` while an
app's tile is hidden after an install that restarted the app manager
(`tileHidden`); `Restart the head
unit to finish setup` while the updater has not run since the Store was
installed, which after the first install is until the next start; `Updater
not running` once it has (while it installs or has installs waiting, the
list stays up for 20 s first, as when it updates itself); `Safe mode` while the deploy tool's safe mode
keeps our tools off, the updater's `safeMode`), **Leave safe mode** in safe
mode (the start screen opens with the focus on it; hidden while an install runs; it asks
the updater to leave it, and the tools start at the next start of the head
unit), a **Check for updates** button, a progress bar for the running
install (hidden when none runs), the rows **Apps** and **Head-unit tools**,
each showing its running install, `Failed` or its number of updates,
**Wi-Fi** and **Preferred connection** (while the uplink reports its Wi-Fi;
"Wi-Fi", below), **Sources** (`Sign in` or `Error` when a source needs it), **Phone access**
(`On` / `Off`), and **Restart head unit**. Apps and Head-unit tools each
open their own list of the rows above, one row per component the updater
lists. Opening the Store also asks for a check. Sources and Phone access
are hidden with an updater that reports no `sources` or `web`. The status
line, like a source's error on its page, wraps over up to four rows on
iDrive 7 (`LT_Label_4Row_1TextDyn`).

**Remove?** names the component (`DOOM 1.0.1`) and has **Cancel** and
**Remove**, which asks the updater to uninstall it. A Remove or Undo update
that fails says why on the component's page (`Needed by Vehicle control`,
`Remove failed: no updater secret`, `Undo update failed: forbidden`).

**Restart head unit** opens a confirm step, *Restart head unit?*, with
**Cancel** (focused first) and **Restart**. Restart asks the updater to
restart the head unit through the Node State Manager (its `reboot`
request). A restart that does not happen, or that the Store could not ask
for (`Restart failed: no updater secret`), shows on the status line,
Settings and the app's page. The row is hidden
while an install runs or waits, and while the updater is unreachable or
already restarting the unit.

## Sources

**Sources** has a status line (a source typed wrong, the updater's refusal
to add or remove one, a speller that could not open; hidden otherwise),
one row per source, its label and the account that reads it (a GitHub
login), else its status: `OK`, `USB` (a source on a plugged-in USB stick),
`Checking`, `Sign in` (no account reaches it), `Error`, `Offline`; then
**Add source**, **Accounts** and **Phone access** (the phone page, for
pasting tokens and for logs). A source's page shows its label and status,
**Channel** (`Releases`, `Branch <name>`, `Tags`), **Account** (the GitHub
login that reads it), **Components** (how many it lists), its error in full and
**Remove** (with a confirm step, *Remove source?*; not for the Store's own
source or a USB source). An https source's page also lists its codes
(`····9TDA`, the last four characters, with the source's answer: its
status, `Accepted` or `Not accepted`); pressing one opens *Remove licence
code?* (`code-remove`), whose refusal shows above Add licence code. **Add
licence code** adds one as Enter licence code does.

On the drawn screens, with an updater that reports sources' `name`, a
source with a **Remove** also has **Edit** (`source-edit`): **Name** (the
owner's own, shown beside its label, never in its place), **Address** and, for a GitHub repo, **Channel**. Name and
Address open the speller with what the source has. An address is taken as
Add source takes one, a GitHub repo for a GitHub source and an https address
for an https one, and a repo's channel is picked on the repo's page.
The refusal of the last change shows beside the title, or on the source's
page after the repo's page. With another address it is another source, and
its pages close.

**Accounts** are the updater's tokens, which belong to no source: the
updater reads each source with whichever one reaches it, so one account
serves every repo it can read and a source added later needs nothing more.
The row shows the account (one), `<n> accounts` or `None`; hidden with an
updater that reports no `tokens`. Its page has a status line (Add token's:
`Checking token`, `Added <account>`, `Add token failed: …`; hidden
otherwise), lists each account, its label (else its login, else its id)
and the sources it reads (`2 sources`, `Unused`, `Rejected` when GitHub
refuses it), then **Sign in with GitHub** and **Add token**. Pressing an
account opens *Remove account?*: its name, the sources it reads, **Cancel**
and **Remove** (`token-remove`).

**Add token** opens the speller (on iDrive 8's drawn screens the keyboard
page, below, showing only the token's last four characters), titled
*GitHub token*; the text confirmed with OK, trimmed, goes to the updater
as `token-add`. The updater asks
GitHub whose token it is before storing it: the status line says
`Checking token` meanwhile, then `Added <account>` once the account
appears, or the updater's refusal. A token the updater already has adds no
account; the status line clears after 30 s.

**Sign in with GitHub** starts the updater's GitHub device sign-in, which
adds an account, and opens its page: **Cancel** (first, so its focus
scrolls nothing away), the QR code of the sign-in page with the code drawn
large beside it, the code and the page's address as text, and the status
(`Waiting for sign-in`, `Code expired`, `Sign-in failed: …`). The page
closes itself once signed in.

**Add source** opens the HMI's own full-screen speller (`src/speller.js`:
on iDrive 7 the free-text speller use case `02076b22-…` that x_call uses,
on iDrive 8 Hmi8's free text speller `b67efc08-…`; the manifest's
usecasemanagement proxies let the app open it), titled *Add source*. On
iDrive 8, while the renderer draws the Store, it opens the keyboard page
instead: the title, the text and App Manager 2's on-screen
keyboard (digits, letters with Shift, `. / - _ :`, `https://`,
`github.com/`, `.com`, Delete, OK), a page of the drawn screens typed by
touch; OK takes the text, BACK or a tab leaves it. The keyboard also has
word keys with a symbols page (`#+=` / `abc`, every printable ASCII
symbol) for text that needs them (`src/store.js` `_type`). The text
confirmed with OK, trimmed, is:

- `owner/repo`, or a repo's address on github.com (`github.com/owner/repo`,
  `https://github.com/owner/repo`, with or without `.git` or a trailing
  slash): a GitHub repo. `…/tree/<branch>` adds it at once with `source-add`
  `type: "github"`, `repo`, `channel: "branch:<branch>"`. Without a branch
  the status line says `Checking <repo>` while the updater is asked what the
  repo has (`source-probe`). The repo's page opens,
  a repo with no choices is added without a channel, or
  the status line says why not (`Add source failed: Offline`, `GitHub limit
  reached. Try later or sign in.`, `… is already a source`, `the updater did not answer`
  after 30 s, `updater not running` when it goes away).
- any other `https://host/path` address (the scheme in any case), or
  `host/path` without the scheme when the host name has a dot (no GitHub
  owner does), a catalog: `source-add` with `type: "https"`,
  `url` (`https://host/path`).
- anything else, a github.com address that is not a repo's included:
  `Not owner/repo or https://host/path: …` on the status line.

The updater's refusal (`… is already a source`) shows on the status line.

**A repo's page** (`ST_OnlineApps_StoreSourcePick`; the drawn `pick`
page) offers the channels available for that repository. **Branch** opens
the list of branch names. Choosing a release channel or a branch adds the repo (`source-add` with
`channel` `releases`, `tags` or `branch:<name>`, and `repo` as GitHub
spells it, the probe's `name`) and closes the page. A
repo no account reaches shows `Not found or private`, **Sign in with
GitHub** and **Add token** (the status of an Add token pressed there
shows on the page until the repo's next answer); once the accounts change
it is asked about again and lists its choices, or, with none, is added
without a channel. A failure on the page shows with **Try again**. BACK
from the page ends the adding. The page opens only once the HMI has
given the focus back from the speller or the keyboard page. Leaving the keyboard of an Add token pressed there, with OK,
its back button or BACK, returns to the repo's page.

Leaving the speller or the keyboard page without OK, or OK with nothing
typed, sends nothing. A
USB stick holding a catalog or a repo tree appears in the list by itself
([mgu-updater](../../native/mgu-updater/README.md)).

## Storage

On the drawn screens, **Settings → Storage** shows the updater's local
readings for Data (`/var/opt`) and System (`/`). Available space excludes
blocks reserved by the filesystem. File slots count free inodes. The Store
warns below 1 GiB or 4,096 free file slots on Data, below 10 MiB or 128 free
file slots on System, and when all app IDs are taken. An install can need
more space than these warning thresholds. An updater without System readings
leaves that column showing dashes.

App ID counts come from the deploy tool's last status report. Unregistered
IDs own files but have no matching entry in the app registry. They can
include installs in progress. The count alone cannot identify abandoned
data or show how much space it uses. A dash means no reading is available.

## Phone access

**Phone access** turns the updater's phone page on or off (`On` / `Off`)
and, while on, shows the QR code of the page's access URL (with its token)
and the URL as text, and the page's error. The updater leaves the access
URL in the app's data folder (`data/web-url`, one line, owner the app's
uid, 0400) while the page is on. Neither the sign-in code, the phone
page's address nor the secret goes into a log line.

## Wi-Fi

On the drawn screens, Settings has **Wi-Fi** while the uplink reports its
Wi-Fi (`state.uplink.wifi`), with
its state: `Online · <network>`, `Connected · <network>` (joined; the
uplink uses another device or waits for DHCP), `Connecting · <network>`,
`Not connected`, `Not used`, `Unavailable` (no radio, or the car uses it),
`Failed`, `Error`; the page shows the reason. While Wi-Fi is not joined and
wireless CarPlay or Android Auto keeps the uplink from searching by itself
(`wifi.paused`), the row and the page's status line say
`Paused for wireless CarPlay` (or Android Auto). While Wi-Fi is joined and
the uplink reads the access point's frequency (`wifi.freq`), the row and the joined network's row on the page add its band
(`Online · <network> · 5 GHz`, `· 2.4 GHz`). Above the networks, while Wi-Fi is on
and the uplink has it (`wifi.allow5ghz`), **Allow 5
GHz** is a switch (`wifi-5ghz`) with `May
cause CarPlay issues` under it: off, the uplink joins a network seen on
2.4 GHz there only. Joined on 5 GHz to a
network without 2.4 GHz with it off (`wifi.fiveOnly`), the panel says
`This network is 5 GHz only: CarPlay audio may drop`, or, for a network
named like an iPhone's hotspot, `On the iPhone, turn on Maximize
Compatibility`. Its page lists,
while Wi-Fi is on, the network joined first, then the latest scan's,
strongest first, then saved ones out of range, each with `Online` /
`Connected` / `Connecting`, `Saved`, `Secured` or `Open` and its signal
(`Strong`, `Good`, `Weak`). A press on a saved or open network joins it
(`wifi-connect`); on a secured one not saved yet it opens the password:
on iDrive 8's drawn screens the keyboard page with word keys and the
symbols page, titled with the network, whose **Connect** takes 8 to 63
characters; otherwise the HMI's speller. The password goes to the updater
in that request and is kept nowhere, logged nowhere. A saved network has
**Forget** (a confirm step, `wifi-forget`). The panel shows the state,
address and signal, the uplink's error (a join that failed) or the refusal
of the last request,
and **Use Wi-Fi** / **Don't use Wi-Fi** (`wifi-enable`: whether the uplink uses Wi-Fi; Use Wi-Fi unblocks a soft-blocked radio and leaves it on) and **Scan** (`wifi-scan`, also
asked when the page opens).

**Settings → Network options** has **Preferred connection** while
the Wi-Fi row is there. It shows the group the uplink tries first and
opens its page: Automatic, Wi-Fi, USB (adapters and LTE sticks),
Phone (Android and iPhone tethering): the uplink's `preferred` values
`wifi`, `usb`, `phone`; the one preferred marked, the one in use said so; a press makes it the one the uplink tries first
(`uplink-prefer`), the others staying fallbacks. Below them, while the
uplink has it (`usbPhone`),
**Phone over USB** is a switch (`usb-phone`): off, the uplink leaves phones
plugged in over USB alone, so they keep playing audio and are not asked to
trust the car.

The widget screens have the same on their start screen, under the same
condition, so the head unit can get online without the renderer:
**Wi-Fi** (its state, as Settings' row) opens *Wi-Fi*: the state, the
uplink's error or the refusal of the last request, **Use Wi-Fi** (`On` /
`Off`), **Allow 5 GHz** (`On` / `Off`, while Wi-Fi is on and the uplink has
it), **Scan** (`Scanning` while it scans; also asked when the page opens)
and a row per network (its name | its state and signal), whose press joins it
or, for a secured one not saved yet, opens the HMI's speller for its
password. **Preferred connection** (the group preferred) opens its page:
what the uplink is online or connecting through (or the refusal), a row
per group (`Preferred`, `In use`) and **Phone over USB** (`On` / `Off`,
while the uplink has it). There is no Forget there. On iDrive 8 the state
of these rows follows the name (`Wi-Fi · Not used`, `Home · Secured ·
Strong`).

An app install can restart the head unit's app manager, which closes every
running app, the Store included. When the Store closes this way, or is the
app being updated, the updater carries on, and the Store shows the result
when it is opened again.

## Layout

```
mgu-app.json               the source package's manifest: tree, modules (bundle ids from 10000 in this order), oap-sdk names
src/store.js               the app: updater client, widget screens, which set of screens shows
src/store_view.js          the texts from the updater's state (both sets of screens)
lib/client.js              mgu-updater's socket client, copied by tools/build.js
src/qr.js, src/qrcodegen.js  QR codes (Project Nayuki's generator 1.5.0, src/LICENSE-qrcodegen.txt)
src/speller.js             the HMI's free-text speller
src/store_drawn.js         the drawn screens: renderer connection, placement, pages, host states, proxies, touch, pictures
src/store_frame.js         one frame: the screen, its values, what can be pressed, the focus ring; the placement
src/store_compact.js       the screens laid out for iDrive 7's box
src/store_ui.js            the drawn screens' values from the updater's state
src/store_elements.js      the Store's own element: QR code
src/am_screens.js          the screens (App Manager 2's screens.json, with the Store's pages)
src/am_gpu.js, src/am_elements.js, src/am_widgets.js, src/am_store_widgets.js
                           App Manager 2's element drawing (no gauges, no HMI icon atlas)
locales/<code>.json        a language's words (README "Languages")
src/i18n.js                the words in the display language
src/locales.js             the languages, written by tools/gen_locales.js
src/kit_*.js               the kit: record, canvas, vicons, png, themes (MIT, src/LICENSE-kit.txt);
                           kit_fonts.js maps its families onto Inter, and a language's font onto its own atlases
package/fonts/inter.{json,bin}  base Inter glyph atlases
../../native/mgu-store-fonts/fonts/  language glyph atlases, shipped as the Store fonts tool
lib/mgu_render_client.js   mgu-render's client, copied by tools/build.js
tools/gen_locales.js       src/locales.js from locales/*.json
tools/gen_rhmi.js          application.xml + uiDescription.json for iDrive 7 and 8 from one table, and the RHMI texts
tools/build.js             languages, RHMI, lib/, the source package, and given a donor the OAP tgz
tools/bake_fonts.py        the Inter atlases (Pillow, Inter 4.1's TTFs)
tools/bake_inter.py        the Latin, Greek, Cyrillic and Vietnamese atlases (Pillow, Inter 4.1's TTFs)
tools/bake_cjk.py          the Noto Sans SC, TC, JP and KR atlases (Pillow, google/fonts' TTFs, SHA-256 checked)
tools/gen_screens.py       src/am_screens.js from App Manager 2's screens.json
tools/fixture.js           an updater state with one of everything, and the drawn screens over it
tools/test_*.js            the tests (Build, below)
tools/shots.js             screenshots of the drawn screens through mgu-render --replay (STORE_LANGUAGE: in that language)
tools/make_icon.py         the 140x140 tile icon
package/       staged package tree (no javascript/: the build writes it; the release names it robertn_store@<version>)
```

## Build

```sh
cd apps/robertn_store
node tools/build.js                                # robertn_store@<version>.src.tgz
node tools/build.js --sdk <donor .tgz|.js>         # and robertn_store@<version>.tgz (MGU_SDK_DONOR)
node tools/test_view.js && node tools/test_rhmi.js && node tools/test_qr.js && node tools/test_speller.js &&
    node tools/test_screens.js && node tools/test_store.js && STORE_HMI=ID8 node tools/test_store.js &&
    node tools/test_tilt.js && node tools/test_i18n.js
(cd ../../native/mgu-render && make test) && node tools/test_drag.js && node tools/shots.js <out dir>     # screenshots
```

The published artifact is the source package: `mgu-app.json`, the modules
and the staged tree. The deploy tool on the unit links it against the
oap-sdk of an app already there and installs the result
(deploy/README.md, "Source packages"); the folder itself is that package,
so a source following a branch builds it straight from a checkout
(`mgu-repo.json`). With a donor on the build machine (an OAP app's tgz or
`javascript/app.js`, never committed) the build writes the same OAP tgz
the unit builds.
`lib/client.js` and `lib/mgu_render_client.js` are committed: run the build
after `native/mgu-updater/js/client.js` or
`native/mgu-render/js/mgu_render_client.js` changes and commit the copies.
The Store requires the deploy tool, the updater and mgu-render
(`release.json`), so an install puts them on first.
