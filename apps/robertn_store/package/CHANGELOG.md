# Changelog

## Unreleased

## 0.9.68

- A source can be edited: its page has Edit, for its channel, its address while nothing is installed from it, and a name of your own shown beside the address.
- iDrive 7: opening text entry with the controller no longer types a first letter by itself.
- iDrive 7: text entry for the proxy's and the DNS server's address opens with the current one.

## 0.9.67

- Keep the sign-in QR code tied to the current address, limit memory use when icons are missing, and fit the usage statistics text in Japanese, Russian and Ukrainian.

## 0.9.66

- Keep a Wi-Fi tap on the network you chose when the list refreshes. Recover from interrupted scrolling and show the result of the latest licence check.

## 0.9.65

- With an updater that reports a failed save, Phone access warns when the setting may change back after a restart.

## 0.9.64

- Other Stores can no longer take over the updater and leave this Store failing with `forbidden`: the Store guard puts it back at the next start of the head unit.

## 0.9.63

- Language fonts install separately on the data partition to save system space. All languages remain available offline.
- Settings → Storage shows System and Data side by side. Low system space or file slots trigger a warning on the Store home page and in Settings.

## 0.9.62

- Restart head unit, Remove and Undo update say why when they fail, instead of closing with nothing done.

## 0.9.61

- Settings → Save logs keeps the Store's logs on the head unit, so they survive a restart. Download them later from the phone page's Logs.

## 0.9.60

- Names with accented, Cyrillic or Greek letters, like a Slovak Wi-Fi network, are drawn whole when the display language doesn't use those letters. They no longer show "?".

## 0.9.59

- Settings has larger touch targets. Wi-Fi controls sit above the network list. Preferred connection, DNS and Proxy are under Network options.
- Sources brings repositories, web catalogs and USB together. The USB card stays visible between drives. Browse and install apps and tools in Store.
- Add source shows the channels available for a GitHub repository. Choose Branch to browse or search its branches.

## 0.9.58

- Check now in Settings and Check for updates on the widget screen are disabled while the Store checks for updates.

## 0.9.57

- Settings → DNS lets you test your connection, choose a provider or enter an IPv4 address with a compatible Internet uplink. Network (recommended) restores the network’s own servers even while offline.

## 0.9.56

- The funnel beside Tools filters All, Apps and Tools by one or more sources. Update counts and Update all cover every source.

## 0.9.55

- The Store clears the error from a refused Wi-Fi request when the Wi-Fi link changes.

## 0.9.54

- Settings shows storage use, remaining file slots and app ID counts with a compatible updater. The Store warns when storage or file slots run low or no app IDs are free.

## 0.9.53

- Cancel on the page of an app or tool whose install, update, removal, Undo update or Set up waits; while any wait, Installed offers Cancel all in Update all's place. The one that runs goes on.

## 0.9.52

- iDrive 8: on the screens the Store shows without the renderer, every row shows its whole state after its name (`Apps · 1 update`), in lists too.
- iDrive 8: Add source, Add token, Enter licence code, the proxy and a Wi-Fi password open the head unit's own speller on the screens the Store shows without the renderer.

## 0.9.51

- Wi-Fi and Preferred connection on the screens the Store shows without the renderer: join a network (on iDrive 7 a secured one's password in the head unit's speller), Use Wi-Fi, Allow 5 GHz, Scan, the preferred connection and Phone over USB, so the head unit can get online to install or repair the renderer.

## 0.9.50

- Opens on a tap even when the head unit starts it slowly: it tells the head unit it has started sooner, and opens its first screen itself once "Loading app..." has gone.
- With a renderer that decodes pictures, the first screen shows the apps' icons at once.
- Opens faster: the first screen comes before anything else the Store sends the head unit, each of its other screens gets ready when it first opens, and the check for updates it starts on opening stays light.
- Opens sooner and uses less memory: a smaller bundle, the QR code, speller and iDrive 8 screen code loaded when first used, and its first steps run side by side.

## 0.9.49

- Lists apps a source offers without a download as Not owned, each with its page, a QR code to buy it and Enter licence code, or as Pending with the source's status; an https source's page lists its licence codes, with Add licence code and Remove.

## 0.9.48

- Opens faster, uses less memory (including smaller app icon caches on iDrive 7 and on-demand base fonts), and scrolls and navigates more smoothly with dial or touch.

## 0.9.47

- Smaller app package with lower memory use and smoother scrolling: translations load only for the active language, font data is more compact, and app icons decode as they scroll into view.

## 0.9.46

- Add source takes a catalog address without `https://`.

## 0.9.45

- While the updater is installing or has installs waiting, the list stays on screen when it restarts.

## 0.9.44

- A page that stays as it is is not drawn again while it is shown.
- The Store asks the updater for the catalog texts of its display language only and for download progress on its own, which keeps its memory use lower during installs.

## 0.9.43

- An app whose source was removed names that source's repo.

## 0.9.42

- Settings → Share usage statistics turns the daily anonymous usage statistics on or off.

## 0.9.41

No change on screen: the renderer client it carries is updated.

Restart now, Restart head unit and the confirm step's Restart are greyed
out while an install, update or removal runs or waits, and can be pressed
again once nothing is left.

## 0.9.40

On the drawn screens, Store has Leave safe mode in the deploy tool's
safe mode, as the widget screens do.

## 0.9.39

In the deploy tool's safe mode the status line says Safe mode, and Leave
safe mode under it leaves it.

## 0.9.38

Settings shows every Access row at once: when they do not all fit at full
height, each row shows its state on the same line as its name.

## 0.9.37

Tilting the controller right or down moves the focus to the nearest item that way: across the app grid, from the side menu to the grid, to a row's button. With idrive7-apps' controller gate loaded, tilting up and left moves it too, and tilting left with nothing further left goes back a page.

## 0.9.36

The Store page opens with the Apps filter selected.

## 0.9.35

No changes.

## 0.9.34

A Remove the updater refuses says why on the component's page, such as
*Needed by Waze on cluster* when another installed app needs it.

## 0.9.33

Text with ‘ ’ “ ” or a no-break space, such as an iPhone hotspot named
Alex’s iPhone, shows them as plain quotes and a space where the font has
no glyph for them, not as "?".

## 0.9.32

The time after *checked* in the status line is in the head unit's time
zone, the same as the HMI's clock.

## 0.9.31

The package's files are in `package/` in the repository, and the Store's fonts folder is found there through `mgu-app.json` when it runs from the repository. Nothing changes on the head unit.

## 0.9.30

**Preferred connection** is a row in Settings, below Accounts, showing the
connection tried first; it opens the Preferred connection page. The
Access card shows Wi-Fi, Accounts and Preferred connection at once: on
iDrive 7 the head unit and version lines sit below them, on iDrive 8 in
the card's header beside ACCESS. The page
has **Phone over USB**, a switch for whether the uplink uses phones
plugged in over USB (mgu-uplink 0.7.7, through mgu-updater 0.8.32); off,
a plugged-in phone keeps playing audio and is not asked to trust the car.
The switch shows only while the uplink and updater have it. The Wi-Fi
page has no Preferred button: Settings' row is the way in. In every
language.

## 0.9.29

The Store's tile keeps its name in the Apps menu after the app manager
stops the Store: the tile shows the name and icon the app manager gives it.

## 0.9.28

A tool whose install step waits after a firmware update (mgu-updater
0.8.31's `needsSetup`) shows **Needs setup**, and its page has **Set up**,
which runs the step; a press on its row on the widget screens does the
same, and after a Set up that failed, Try again sets it up again. Both in
every language.

## 0.9.27

The status line says **Restart head unit to install apps** while the
deploy tool holds app changes until the next start (mgu-updater 0.8.30's
`mainappGuard`), and **Restart head unit to show** an app whose tile an
install that restarted the app manager left hidden (`tileHidden`), in
every language, after any install or restart error.

## 0.9.26

On the Wi-Fi page, **Allow 5 GHz** has the note `May cause CarPlay
issues` under it, and the button that switches Wi-Fi on or off reads as an
action in every language (Romanian `Activează Wi-Fi` / `Dezactivează
Wi-Fi`). Clearer words on the Wi-Fi page in Finnish, Japanese, Polish,
Romanian and Slovenian.

## 0.9.25

The Wi-Fi page has **Allow 5 GHz** (mgu-uplink 0.7.6), off by default:
the uplink then joins a network seen on 2.4 GHz there only, which keeps
5 GHz to wireless CarPlay and Android Auto. Joined on 5 GHz to a network
without 2.4 GHz, the page says `This network is 5 GHz only: CarPlay
audio may drop`, or for an iPhone's hotspot `On the iPhone, turn on
Maximize Compatibility`. Requires mgu-updater 0.8.28, which relays the
setting.

## 0.9.24

While wireless CarPlay or Android Auto keeps the uplink from searching for
its Wi-Fi networks by itself (mgu-uplink 0.7.5), Settings' Wi-Fi row and
the Wi-Fi page say `Paused for wireless CarPlay` (or Android Auto). Scan
and the networks work as before.

While Wi-Fi is joined and the uplink reads the access point's frequency
(mgu-uplink 0.7.5's `wifi.freq`), Settings' Wi-Fi row and the joined
network's row on the Wi-Fi page add its band: `Online · <network> ·
5 GHz`, `· 2.4 GHz`. Without it they are as before.

## 0.9.23

Settings has **Proxy** (Off, or the proxy's address) beside Wi-Fi and
Accounts: its page turns the proxy downloads go through on or off and
sets its address (`http://host:port` or `socks5://host:port`, with a user
name and password if it takes them), checked before it is saved. Shown
with mgu-updater 0.8.27 or newer.

## 0.9.22

**Update all** asks for the Store's own update last, so the Store stays
open and shows the other updates until its own one closes it.

## 0.9.21

Removing an app lists, in its confirm step, the tools only that app uses
(mgu-updater 0.8.25 names them), with **Remove all**, which removes the app
and then those tools. **Remove** removes the app alone. The list wraps
over two lines on the drawn screens and four on iDrive 7's widget screens.

## 0.9.20

Tiles, Installed rows and the widget screens' rows show who an app or
tool comes from: its repo's owner (`IterioDev`), a catalog's host, or a USB
stick's label. Where two of them with the same name come from one owner's
two repos, those show `owner/repo`. A component's page shows the full
`owner/repo`.

## 0.9.19

The Store, its tile name and the titles and descriptions of the catalog's
components are in every display language the head unit offers. Arabic,
Hebrew and Thai show on the tile and the widget screens; the drawn screens
stay English in those three. Tab and side-menu labels too long for their
place are drawn smaller.

## 0.9.18

Store and Installed have **Restart now** while an app or tool waits for a
restart, beside Update all on Installed. It opens the same confirm step as
Settings' Restart head unit.

## 0.9.17

An installed app or tool that does not work until it is set up again
(after a firmware update) shows `Not working`, and its page says why.

## 0.9.16

Restart head unit carries the updater's secret, which mgu-updater 0.8.14
asks for once this Store is installed. A restart the updater refuses shows why and when one is possible.

## 0.9.15

An error shows in full. A component's page has its failure above the
description, wrapped over as many lines as it takes. On iDrive 7's widget
screens the status line and a source's error wrap over up to four rows.
GitHub's rate limit reads `GitHub limit reached. Try later or sign in.`

## 0.9.14

Undo update on the page of an app or tool the updater can take back to its
version before, after a confirm step. Each connection to the updater says
which Store version this is, so a Store update that does not start goes
back by itself. Needs mgu-updater 0.8.7.

## 0.9.13

The Store is in the head unit's display language: English, or Simplified
Chinese while the HMI is in Simplified Chinese (translated by
JackieZ123430), and it follows a change at once, the drawn screens and the
widget screens alike. Names, versions, sources and errors are shown as they
are. Each language is one file of words (`locales/<code>.json`); Chinese is
drawn with Noto Sans SC, its common characters included, loaded only while
Chinese is in use.

## 0.9.12

Installed lists the apps and the tools that something runs or waits on
first: an install, update or removal running or queued, an update, a
failure, a restart pending. The rest follow, each part in the catalog's
order, and a row moves as its state changes, except while the focus is on
one of the lists' rows, which then stay where they are.

## 0.9.11

Dragging a list or grid moves its rows without building the page again:
the page without them and the rows around the ones shown are drawn once
and kept by the renderer, and each drag frame places the rows, which takes
a fraction of a millisecond in place of a whole page build. They are drawn
ahead once a page with a scrolling list has stayed for 0.3 s, kept from one
swipe to the next while the page shows the same, and dropped while the
Store is hidden. Another page ends a drag, and its first frame waits up to
0.1 s for its pictures, so a page is shown whole. The rows stop on
whole pixels, where a press then finds them. A new state from the updater
or a picture decoded during a drag waits for its release (pictures redraw
the cached rows); a state the page shows already builds nothing. The Store
asks the renderer for up to 60 frames a second (mgu-render 0.6.2's
`fps.robertn_store` setting gives it another). While mgu-render's
stats-log is on, the Store's line also splits its builds into model and
layout and counts the drag frames, and each step of its frames and touches
goes to `/dev/shm/robertn_store-trace.log` beside mgu-render's trace.

## 0.9.10

While mgu-render's stats-log (`/run/mgu-render/stats-log`) exists, the
Store logs once a second the frames it built and sent, their times, the
touch events and its CPU.

## 0.9.9

Dragging a list builds the drawn frame only when the renderer asks for the
next one (its TICK), not on every finger move while the renderer still has
the frame before.

## 0.9.8

An app install queued for the next start (iDrive 8: MainApp takes the
app only then) shows `Restart pending` instead of Install or Update
again, on its tile, its row and the Installed tab, and is not counted
as an update; its page offers Restart head unit. Before, a first
install showed Install once it finished (with mgu-updater 0.8.2 the
updater reports it pending), and a press installed it a second time. An
app whose removal is queued shows `Restart pending` too.

With mgu-updater 0.8.2: a queued first install can be removed, which
drops it from the queue; an app whose removal is queued for the next
start offers no Remove again. A change the last start failed to apply
shows as Failed with the reason (the updater's error): Try again repeats
what failed, the removal or the install, and an install that failed can
also be cleared with Remove.

## 0.9.7

An installed tool's page shows what the tool says is wrong (the updater's
`problem`, mgu-updater 0.8.1): the Renderer's `In-page drawing unavailable:
<reason>` when it could not make its HMI page template (mgu-render 0.4.1).

## 0.9.6

Wi-Fi and the preferred connection, on the drawn screens (from IterioDev
App Manager 2.0.6 Wi-Fi pages): Settings has Wi-Fi with its state while
the uplink reports its Wi-Fi (mgu-uplink 0.7.0, through mgu-updater
0.8.0; without them the Store is as before). Its page lists the networks (the
one joined, the latest scan's, saved ones out of range) with their
state and signal; a press joins a saved or open network, or asks a
secured one's password: on iDrive 8 the keyboard page with word keys
and symbols, Connect from 8 to 63 characters; on iDrive 7 the HMI's
speller. Forget (with a confirm step), Use Wi-Fi / Don't use Wi-Fi, Scan (also when the
page opens), and the preferred connection: Automatic, Wi-Fi, USB or
Phone, tried first with the others as fallbacks. Wi-Fi the car itself
uses shows as Unavailable, with the reason. A password goes to the updater
only and is not logged. The keyboard page's text box can have a caption,
and its Enter key a minimum length.

## 0.9.5

Typing works on iDrive 8: while the renderer draws the Store, Add source
and Add token open a page with the text and an on-screen keyboard (from
IterioDev App Manager 2.0.6 keyboard): digits, letters with Shift,
`. / - _ :`, `https://`, `github.com/` and `.com`, Delete and OK, typed
by touch, one character per tap. A token shows only its last four
characters. OK takes the text as the speller's OK does; BACK or a tab
leaves the page and sends nothing. The keyboard also has word keys with
a symbols page (`#+=` / `abc`) holding every printable ASCII symbol, for
text that needs them. iDrive 7 and the widget screens keep the HMI's
speller.

## 0.9.4

Touch scrolling of the Store's grids and lists follows the finger and
stops wherever it is let go, a row part way out of view included; a
part-shown tile or row takes a tap on its shown part. The controller
scrolls the focused item fully into view.

## 0.9.3

Each Store and USB tile names its source under the title: the repo's
name, owner/repo where two sources share a repo name, a catalog's host.
Installed rows name it after the version. The tile icons are a little
smaller to make room for the line. The app page's title is the app's
name alone; its `from …` line names the source. The status line and
*Remove?* name the source of an app another source lists under the
same title, as in `Downloading 42 % · DOOM (idrive7-apps)`.

## 0.9.2

The Store lists only what is for this head unit: an app or tool for the
other iDrive only no longer shows on the Store, Apps, Tools and USB lists,
unless it is installed, so it can still be removed.

## 0.9.1

On iDrive 8 the Store has its tile and opens, drawn by the renderer; touch,
the controller and BACK work, going back one page at a time. Needs
mgu-deploy 0.5.1, which gives it its tile, and mgu-render 0.3.1.

## 0.9.0

Add source offers what a GitHub repository has. After `owner/repo` (or a
repo's github.com address) is typed, the updater is asked what the repo
has (`source-probe`), and a page lists only that: Releases if it has a
release, Tags if it has an x.y.z tag, and its branches, main and master
first, then the default branch, then the rest. A press adds the repo on
it, under the name as GitHub spells it. A repo with only one of these is added on it with no page, and
one with none (no release, tag or branch a channel takes) without a channel, as typed; a
`/tree/<branch>` address adds that branch at once. A repo no account
reaches gets Sign in with GitHub and Add token on its page, and is asked
about again once an account is added. Offline, a spent GitHub rate limit or
another failure, or no answer from the updater within 30 s or its going
away, shows on the Sources status line, or on the page with Try again.
Add token's status shows on the page only for an Add token pressed there. The page opens only once the HMI has given the focus back from the
speller. Requires mgu-updater 0.7.0; with an older updater the repo is
added as typed.

Each source's component of an id is its own tile and row (mgu-updater
0.7.0): two repositories' Doom are two, each named with its source. A
component's page follows its row when an install gives the row another id,
and shows `Id <id>` when it installs under another id than its source's. An
installed component without an origin shows no source.

## 0.8.2

Add source adds what is typed at once: `owner/repo`, or a repo's address
on github.com (`https://` or not, `.git`, a trailing slash; `/tree/<branch>`
reads that branch), is a GitHub source the updater reads on its releases,
or its default branch when it has none; any other https address is a
catalog. The updater's refusal shows on the Sources status line. Accounts
has Add token: a GitHub token typed in the speller, with `Checking token`,
the account it added, or the refusal on the page's status line.

## 0.8.1

On iDrive 7 the drawn screens are laid out for the renderer's box itself
(1796 x 632 in the page, 1790 x 638 as a layer) at full size: a one-row
header (title, status, filters, online state), small margins, three rows
of tiles, larger text, list rows and buttons, and nothing at the box's
edges. Settings' versions line wraps onto a second line, so every installed
renderer shows. iDrive 8 is unchanged.

## 0.8.0

A component providing what another installed tool provides installs
beside it, as any other: no Replace step (renderers run side by side,
mgu-render 0.2.0). Settings names every installed renderer. The drawn
screens connect to mgu-render's own socket, and to the community one when
nothing listens there. Needs mgu-updater 0.6.0.

## 0.7.1

An app another source's app holds the id of shows `Id <id>` on its page:
the id it installs under (mgu-updater 0.5.3). A package that cannot
install beside it says `Not installable` and why, with nothing to press.

## 0.7.0

The Store's screens are drawn by mgu-render: IterioDev's App Manager 2
(side menu Store, Installed, USB, Settings; a grid of tiles with package
pictures or letter tiles, states and badges; a component's page with
Installed and Available; confirm sheets), on iDrive 7 and iDrive 8, with
the controller (a ring on the drawn page: the HMI's focus over hidden
buttons, or FrontCCU's dial and push inside the page template) and touch. The widget screens show whenever the renderer is not
there, and the Store moves between the two as it comes and goes. A
component providing what another installed tool provides asks Replace?
and installs with replace. Package pictures and authors show where the
updater gives them. Sign in with GitHub shows while the updater
offers it, and a private source a sign-in does not reach shows the GitHub
App's install page as a QR code. The sign-in page has Cancel first, so the
QR code stays in view; a removed source's page closes once the confirm
step has given it back the focus. An iDrive 8 widget layout. Needs
mgu-updater 0.4.0, mgu-deploy 0.3.0 and mgu-render 0.1.1.

## 0.6.0

The package ships no entry point of its own: the build supplies
`javascript/runner.js` from the SDK donor's package, so the Store needs
mgu-deploy 0.2.4 or later to build on the head unit.

A version the updater marks as not for this head unit shows `Not for this
head unit`, is not counted as an update, and a press does not install it.

## 0.5.0

Accounts are the updater's tokens, not a source's: Sources has an
**Accounts** row, whose page lists each account with the sources it reads
(`2 sources`, `Unused`, `Rejected`); pressing one opens *Remove account?*
with its name and sources, and **Sign in with GitHub** adds one. The updater
reads each source with whichever account reaches it: a source's row shows
that account (or `Sign in` when none does), and a source's page has no
sign-in of its own. Needs mgu-updater 0.3.0.

## 0.4.1

With no updater to reach and none run since the Store was installed (no
secret in its data folder: the state the install kit leaves until the head
unit's next start), the status line reads `Restart the head unit to finish
setup`; `Updater not running` once the updater has run.

## 0.4.0

The Store lists the components of every source the updater reads. Sources
lists each source with its status; a source's page shows its channel,
account and component count, signs in with GitHub (a QR code of the
sign-in page with the code beside it) and removes the source after a
confirm step. Add source opens the HMI's speller for owner/repo or an https
address; a GitHub repo then gets its channel: Releases, Tags or Branch.
Phone access turns the updater's phone page on or off and shows its access
URL, which the updater leaves in the app's data folder, as a QR code. A
component the catalog marks `uninstallable` is removed from its row after a
confirm step. Privileged
requests carry the secret the updater leaves in the app's data folder. A
branch's new commit at the same version shows as `Update <revision>`, and a
build on the unit as `Building`.

## 0.3.2

Restart head unit on the start screen restarts the head unit through the
Node State Manager, by mgu-updater (0.1.4 or later), after a confirm step.
The status line no longer says apps restart while an app installs.

## 0.3.1

The Apps and Head-unit tools lists show every component of the catalog,
however many there are.

## 0.3.0

The start screen has the status line, Check for updates and the running
install's progress; Apps and Head-unit tools each open their own list.

## 0.2.0

The app's id is `robertn_store`: the car's own provisioning has a section
named `store` that does not allow it.

## 0.1.2

A row with an update or install available shows it even while a restart
is pending.

## 0.1.1

A row shows "Checking" while the updater checks a newly installed
head-unit tool.

## 0.1.0

The Store: one row per app and head-unit tool in the published catalog, with
its state (installed version, update available, not installed) and the
progress of the running install. Pressing a row installs or updates it
through mgu-updater (native/mgu-updater), which does the download and the
install; the app only shows its state and sends the request.
