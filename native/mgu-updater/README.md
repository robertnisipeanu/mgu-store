# mgu-updater

The head unit's updater: a root daemon that reads its **sources** (GitHub
repos, catalog URLs, USB sticks), compares what they list with what is
installed, and downloads, builds and installs new versions of apps and
root tools, itself included, and removes them on request. The Store app
(`apps/robertn_store`) is its screen, the phone page (`go/webserve.go`,
`go/web/`) its second one. On the Store's request it also restarts the head unit.

Every install goes through the deploy tool
(`/var/opt/mgu-deploy/mgu-deploy.sh install --artifact <file> --yes`,
deploy/README.md), so a component installed over SSH by `mgu-install.js`
is updated or removed by the updater, and the other way round.

How to publish apps and tools for it (the layouts, `catalog.json`,
`mgu-repo.json`, build scripts, App Manager indexes):
[docs/PUBLISHING.md](../../docs/PUBLISHING.md).

## Sources

`/var/opt/mgu-updater/sources.json` (root, 0600) lists them in order; the
Store and the phone page add and remove them:

```json
{ "schema": 1, "sources": [
  { "id": "mgu-store", "type": "github", "repo": "robertnisipeanu/mgu-store", "builtin": true },
  { "id": "cauliflowermossgrape_idrive7-apps", "type": "github", "repo": "cauliflowermossgrape/idrive7-apps", "channel": "branch" },
  { "id": "s-3f9a",    "type": "https",  "url": "https://example.org/repo/catalog.json" }
] }
```

- `github`: a repo, read on its `channel`: `releases` (the `catalog`
  release, else the packages attached to releases), `branch:<name>`,
  `branch` (the default branch) or `tags` (the highest `v1.2.3`, `1.2.3` or
  `<id>@1.2.3` tag). Without one: `releases` when the repo has a release,
  else its default branch. `https`: a `catalog.json` URL, or an App
  Manager index. `file`: a local folder.
- `builtin`: the Store's own source (`builtin_repo`, id `mgu-store`),
  always there. One stored as built-in that is another repository or address
  is put back at start; a local folder stays, for tests.
- **Default sources** (`default_sources`): idrive7-apps, idrive-apps,
  car-apps and idrive7-system-monitor, each added once, at the first
  start of an updater that names it, unless a source of that repo is there
  already. The installers seed the same list (`deploy/sources.json`) and
  never replace a `sources.json` that is there.
- Nothing is signed: trust is HTTPS (and a token, "Tokens") to a source
  the owner added; every download is checked against the size and sha256
  its source lists, or, where the source names none (release assets, repo
  trees), its sha256 is taken on download.
- A source that cannot be read keeps the components it listed last.
- `name`: the owner's own name for a source, up to 64 letters, digits,
  spaces and `- _ ' & ( ) +`. The Store and the phone page show it beside the address, never in its
  place, and nothing else uses it.
- **Blocked hosts** (`blockedHosts`, go/sources.go): `mgu-store.com` and
  its subdomains. Adding an https source there is refused (`mgu-store.com
  is blocked`), and one stored there is removed at start with its codes
  and cached listing. What was installed from it stays installed.

**GitHub without a token.** A public GitHub source read without a token
uses GitHub's web hosts (`github.com`, `raw.githubusercontent.com`,
`codeload.github.com`), which GitHub's API limit of 60 requests an hour
per address does not count. The API is used only for a releases layout
without a `catalog` release, for listing an `apps` folder, and when a
source is added. A repo those hosts do not reach (private, or not there)
is read through the API as with a token.

**Building on the unit.** A repo tree's source packages and build scripts
build on the head unit, without network unless the build asks for it, as
the updater's build uid, within `build_timeout_s` (600) and
`build_max_bytes` (200 MB). docs/PUBLISHING.md, "Build scripts", has what a
build gets and must leave.

**Ids.** Component ids are global on the unit, and each source's component
of an id is a row of its own. An installed component is updated only by the
source that installed it (its origin); another source's listing of that id
shows beside it, `blocked` (`<id> is already installed from <source>`). An
app the updater builds itself (a repo tree's build script or source
package) installs beside it under another id instead: `<id>2`, `<id>3`, …,
and that source's updates land there. A component installed from outside
the updater (`mgu-install.js`, IterioDev's App Manager) is updated by the
source whose listing has its title, the built-in source first. A stick
folder `mgu-install.js usb-repo` wrote from a source (its `mgu-copy.json`,
`{"copyOf": "github:<owner>/<repo>"}` or the catalog's URL) counts as that
source, so a car without internet updates from the stick what that source
installed.

**Requirements and removal.** `requires` (`{"<id>": "<min version>"}`)
installs a missing or older requirement first, from the same source if it
has one at least that version, else from any; a requirement that provides a
capability another installed tool provides counts as met. Apps and
`uninstallable` tools can be removed, unless something installed requires
them. The Store and the tools its setup installs (the updater, the deploy
tool, `mgu-python`, `app-privacy`, `mgu-render`, `mgu-uplink`) are never
removed by the updater, whatever a source says; `mgu-install.js uninstall`
(deploy/README.md) removes them.

**Head units.** Each component may say which head units it is for
(`mguHmi`). One that is not for this head unit is listed, and its install
is refused with the reason (`<title> is for iDrive 8; this head unit is
iDrive 7`).

**Capabilities.** A tool may provide a capability (`mguProvides`; a
renderer package provides `renderer`). Providers of one capability install
side by side (`native/mgu-render/README.md`, "Beside other renderers"). A
component that `needs` a capability is refused until an installed tool
provides it.

**IterioDev's App Manager.** The Store replaces it, and mgu-uplink its
iPhone tether: `oap-appmanager` is `blocked` `Replaced by Store` and
`ipheth-tether` `Replaced by mgu-uplink`, whichever source lists them. When
the App Manager is on the unit, the updater has the deploy tool adopt it
(deploy/README.md, "IterioDev's App Manager"). Each app it installed
updates from the repository it came from, added as a source when needed,
else from the source that lists it. Its row's Remove removes the App
Manager and leaves what it installed.

**idrive7-apps' own installer.** The apps idrive7-apps'
`mgu-app-install.sh` put on the unit update from the idrive7-apps source
once it has read that repository. Nothing is reinstalled: an update builds
the repository's newer version and installs it over the app.

## Tokens

GitHub tokens are the updater's own, not a source's: one token that reads
all the owner's repos serves every source, and a repo added later needs no
new token when a stored one reaches it. They are kept in `credentials_dir`
(`/var/opt/mgu-updater/credentials`, root only); the deploy tool adds them
too (`mgu-install.js token`, deploy/README.md).

- A GitHub source is read with a stored token when one reaches it, and
  without a token only when every token is refused for that repo. A source
  no token reaches is `auth-needed`. A request GitHub's rate limit refuses
  fails with `GitHub limit reached. Try later or sign in.`
- A token GitHub rejects is refused when added. The same text again is not
  stored twice.
- A token is never shown to the Store or the phone page, and goes only to
  `api.github.com`, never to the host a download redirects to. An https
  source is read without a token.

## Codes

An https source can unlock downloads with codes the owner types in the
Store (docs/PUBLISHING.md, "Offers and codes").

- Kept in `credentials_dir/codes.json` (root, 0600), by source: at most 16
  per source, each 4 to 64 characters `A–Z a–z 0–9 -`. Removing a source
  removes its codes.
- Sent with every request to the source's catalog host, in one header
  (`MGU-Codes: <code>, <code>`), only over https; never on a redirect and
  never to another host (downloads, icons). GitHub, folder and USB sources
  have no codes.
- Codes match whatever their case: one already kept in another case is
  refused, and the source's answers count for a code in any case.
- Adding a code reads the catalog with it first. A source that answers
  `ok: false` for it, or answers `codes` without it, has it refused (the
  error is the source's `status`, else `Not accepted`); a source that
  answers no `codes` takes it. A kept code's listing is the source's
  while its codes are still the ones it was read with. Removing one reads
  the source again, after a read under way with it.
- The Store and the phone page get only each code's last 4 characters and
  the source's answer for it, never the code; the source's kept listing
  (`state/sources/<id>.json`) holds the answers by code id.

**Signing in to GitHub.** Sign in with GitHub runs GitHub's device flow for
the GitHub App [mgu-store](https://github.com/apps/mgu-store)
(`github_client_id`): the Store shows the address and the code, the owner
enters them on a phone, and the token GitHub gives is stored, labelled with
the account. An expiring token is renewed by itself. The App reads
repository contents (read-only) and must be installed on the repos the car
reads; the Store shows its install page as a QR code for a private source
that still needs it. An empty `github_client_id` turns sign-in off; a
pasted token still works.

## USB media

A stick is read while it is mounted under `usb_roots` (`/media/<label>`).
The stick's root, `mgu-repo/` and each `mgu-repo/<name>/` that hold
`catalog.json` or `mgu-repo.json` are sources `usb:<label>[/<path>]`, until
the stick goes; `mgu-install.js usb-repo` writes them (deploy/README.md,
"mgu-install"). A stick's `oap/` folder (IterioDev's App Manager's) is
source `usb:<label>/oap`: each `*.tgz`, `*.tar.gz` or `*.mgu` in it is a
component with the id and version of its own `package.json`; the newest of
an id wins. Sticks are only read, and no link on them is followed.

## Installing

When a download, build or verified package needs disk space, the updater
leaves 512 MiB and 2,048 inodes free. Concurrent downloads count against
the same budget until cleanup finishes. An install short of space can
discard downloaded Git blobs and check again. App data, rollback packages
and credentials stay in place. The deploy tool checks the expanded files
and destination filesystems independently.

- Sources are read at start (after `first_check_s`, which also covers an
  uplink that comes up before then), every `check_interval_s`, when the
  uplink comes up, when a stick is put in, and on request (the Store,
  `mgu-updaterd check`).
- Installs run on request; later requests queue, and the ready ones go to
  the deploy tool together ("Several in one run"). The deploy
  tool's own update goes first, the uplink's after those that do not need
  it, the updater's own and the Store's last. The updater installs
  nothing unasked, except to set up again what a firmware update left not
  working and to put back an app the head unit lost: an app install
  restarts every running OAP app.
- While one component installs, the next queued ones are downloaded and
  built, at most three of each at a time, so an install finds its package
  ready ("Ahead of an install").
- An app of ours the head unit's app manager lost (its registry wiped)
  while the deploy tool keeps its package is installed again from that
  package, the Store first, once per start of the head unit, leaving 16 MiB
  and 128 inodes free. An app removed on purpose stays removed.
- On iDrive 7, when the deploy tool reports the provisioning fallback lost
  (`fallback.lost`: our apps are installed, without tiles), the updater has
  it turned on again (`fallback relist`), once per start of the head unit.
- Downloads use HTTPS only, through the internet uplink (native/mgu-uplink).
  A certificate's validity dates are not held against it, since the unit's
  clock may be days off; everything else about it is checked. A download
  that breaks is tried again, from where it stopped when the server
  allows.

### Ahead of an install

What is prepared for a queued request shows nowhere: its row stays
`queued`, and a failure is tried again at its turn, whose own error the row
shows. It ends with the request (a cancel), and starts over when the
source lists something else by then.

- It lives in RAM alone (`scratch_dir`), within `scratch_max_bytes` and a
  quarter of the memory available, 16 MiB of it left for reading sources.
  Without room it waits until some is given back. It gives way when the
  component being installed needs the room.
- Builds run at the lowest CPU and I/O priority, each as a uid of its own,
  up to three at once, as many as fit (a build ahead gets its repository's
  files and 16 MiB; one that needs more runs at its turn). While an install
  runs, a build starts only once no other is under way; those started
  before it finish. A build waits for a queued update of the deploy
  tool or `mgu-python`, and such an update for the build running on them.
- The uplink's update restarts the internet, so it waits for the queued
  downloads and the builds that use the internet, as far as they fit.
- The files several apps of a repository share are read once for the queue.
  A repository that is only read whole and unpacks to more than 64 MiB, or
  an eighth of the memory available, is read at each of its installs.

### Several in one run

An install at its turn takes along the queued ones whose packages are ready
and hands them all to one run of the deploy tool (`install-batch`,
deploy/README.md), when its `status` says it can (`can`); another deploy
tool gets one package a run. The head unit's status is read once after the
run.

- It waits for no package: what is not ready goes with a later run. A
  component goes only once what it requires is installed or goes before it
  in the same run.
- Installed on their own: the deploy tool, the updater, the uplink and the
  Store, each of which the updater checks itself, a tool that came from
  another source, and an app going back to an older version. The installs
  after a queued removal wait for it.
- Each keeps its own row, progress and error. One that fails is put back
  alone. Cancel takes off any that has not begun, the one whose turn it was
  too: an app waits behind the tools of its run.
- What the run leaves for another stays queued with its package, without an
  error. After a run that began nothing, the first goes alone.
- When a run is stopped halfway, what it had installed stays, what it was
  installing says why it failed, and the rest is installed by the next run.

### Versions

A row's status compares the installed version with its source's listing:
`update` below it, `installed` at it, `newer` above it. Above it, the row
is an `update` (the Store's Update, to the lower listing) when the
source's repository never published the installed version: the source
lists `highest`, the highest version it ever published (docs/PUBLISHING.md,
"2. Catalog"), and the installed version is above it and above every
version and `highest` any listing of the same repository holds or held
(the source's own listing, read or kept, and copies of it on sticks;
`state/published.json` keeps, for each installed component and by the
repository of one of the unit's sources, the highest each listing showed,
a stick's only as the copy of one of them its `mgu-copy.json` names). That is
a build someone else published under the same id, a local build, or one
the builtin installed while it named another repository.

So an older copy of the source on a stick offers no way down from a
version the unit has seen the source publish, and a source without `highest` keeps every version above its listing. A
listing kept under a source's id from another repository (the builtin
moved: the listing names another, or its artifacts are another GitHub
repository's releases) is not that source's. A component another source installed keeps
to that source ("Ids"). A row goes back only while nothing installed
requires it above the listing (an installed tool's own requirements,
else the installed component's recorded ones, else its listing's). Nothing
of this installs unasked: an app goes back through the deploy tool's
`install --older` (its data kept) only when asked from the Store or the
phone page, for the listing being installed; a tool as any install.

### DNS

Settings → DNS in the Store and on the phone page is available when the
uplink reports `dns`. Network (recommended) uses only the network's servers.
Choosing Google, Cloudflare, Quad9 or a custom IPv4 address sends app lookups
to that resolver across connections. Test connection checks the current DNS.
Both the test and a provider selection make a fresh lookup and direct TLS
connection to `github.com` as the download user, without credentials or a
proxy. A failed check leaves the setting unchanged. Network needs no check.

### Through a proxy

Downloads can go through a proxy, for networks where GitHub is slow or
blocked. Set it in the Store (Settings → Proxy), on the phone page, or in
`/var/opt/mgu-updater/updater.local.conf` (then restart the updater or the
head unit):

```
proxy = socks5://192.168.8.1:7891
```

- `http://host:port` (a proxy that takes `CONNECT`) or `socks5://host:port`;
  with a user name and password as `socks5://user:password@host:port`
  (characters such as `@`, `:` or `#` in them written as `%40`, `%3A`,
  `%23`).
- Everything goes through it: GitHub, catalogs, packages, pictures, every
  redirect, and the downloads of a build on the unit.
- TLS runs through the proxy to the server itself, with the same
  certificate checks. The proxy gets its own user name and password only,
  never a token.
- The proxy looks up the names of what is downloaded itself, so a name
  server that answers wrongly on the car's network does not matter.
- When the proxy is down or refuses, the error says so, e.g. `proxy
  192.168.8.1:7890: connection refused`.
- The log and the Store show only the proxy's host and port.
- An empty `proxy` (or off in the Store) downloads directly again.

### Its own uids

Builds, downloads and the phone page each run as a uid of the updater's
own, with no account: the build (three, for the builds side by side), fetch
and web uids. The updater picks free
numbers above the uid ranges the app manager hands apps, and picks again
when something takes one later. To fix a number instead, set `build_uid`,
`build2_uid`, `build3_uid`, `fetch_uid` or `web_uid` (and `build_gid`, …) in
`updater.local.conf`.

### Updating itself

A new version of the updater that does not come up, or cannot read its
sources, is not kept: the previous version comes back and the Store shows
why (`0.5.0 not kept: it cannot fetch the catalog …`).

### Tools the updater runs on

A new version of the deploy tool or the uplink is checked right after its
install, and the version before is put back when the check fails. The
Store row then shows Failed, with "<new> does not run; <old> kept" or
"<new> gives no internet; <old> kept".

| Tool (`updater.conf`) | Check |
|---|---|
| `deploy_tool` (`mgu-deploy`) | answers `status --json` within 60 s |
| `uplink_tool` (`mgu-uplink`) | within `bootstrap_check_s` (90 s) the internet is back and the first network source answers; not checked when there was no internet before the install |

A Store update that does not start, or whose tile does not show, within 2
minutes goes back to its version before: `<version> did not start;
<previous> is back`.

## Restarting the head unit

The Store's **Restart head unit** sends `{"op":"reboot"}` with the secret,
and the daemon runs the `reboot` command (`/usr/bin/nsm_control
--requestRestart 7 --normal`): the same normal restart the HMI's own restart
asks for.

- Before it runs, the start's boot id goes into
  `/var/opt/mgu-deploy/restart-requested`, so the deploy tool's safe mode
  never counts the restart as a failed start (deploy/README.md, "Safe
  mode").
- Refused (`an install is running`) while an install runs or waits. Once
  the restart is under way, installs are refused (`the head unit is
  restarting`).
- The state's `rebooting` is true from the request until the unit goes
  down. A restart that does not happen sets `rebootError`.
- A request without the secret is refused (`forbidden`), except from a
  Store older than 0.9.16, which sends none; such a request is refused
  before the unit has been up 4 minutes, within 10 minutes of the last
  restart the updater asked for, and after 3 in the last hour.

## Phone page

A page the car serves to a phone, with most of what the
Store does, for typing on a phone instead of the car. It has the Store's
tabs, each component with its icon (`/api/icon`), and the phone's Back
goes back a page:

- **Store** and **Installed**: the apps and head-unit tools with their
  state and the running install's progress around their icons; a
  component's page has Install, Update, Retry, Set up, Undo update and
  Remove (with the tools only it uses, when asked), its description and
  details. Check for updates, and Update all on Installed.
- **Settings**: Sources (add a GitHub repo, `owner/repo` or its address,
  picking Releases, Tags or a branch from what the repo has, or a catalog
  URL; a source's page edits its name, address and channel, or removes
  it), GitHub accounts (a pasted token, or Sign in with
  GitHub), the uplink's Wi-Fi (Use Wi-Fi, Allow 5 GHz, Scan, join a network
  with its password, Forget), the connection tried first and Phone over
  USB, the proxy, usage statistics, and Logs: the updater's log, the
  components' journals, `journal` and `system`, each shown, copied or
  downloaded, Download all logs (with the updater's state) as one file, and
  the archives the Store saved on the unit ("Saved logs"), newest first, each
  downloaded.

`journal` is the end of this boot's journal, the car's services included:
its last 20000 lines, at most the newest 4 MB of them.

`system` is a snapshot of the unit, taken when asked: uptime, load and
kernel; each CPU state's share over 3 s and the kernel's pressure figures
when it has them; `/proc/meminfo`; every process (and each kernel thread
that used CPU) with its CPU over those 3 s (100% is one CPU), memory, swap,
threads, state, uid, systemd unit and command line, busiest first; the
same summed per unit; free space on `/`, `/var`, `/var/opt`, `/tmp` and
`/run`; each network interface with its state, radio and IPv4 addresses,
`/proc/net/wireless`, `iw dev` where the unit has `iw`, and the uplink's
`status.json`; Wi-Fi power (below); and the kernel's out-of-memory lines of
the last 2 days.

**System partition usage** in the `system` log lists each package and
temporary copy in MainApp’s two `preinstalled_apps` directories and
attributes installed services and drop-ins to tools. It ranks the largest
32 other files, 24 directories including descendants and 24 most recently
changed other files of at least 64 KiB (by inode change time). These lists
overlap. Paths alone cannot tell which installer wrote a file.

**Data partition usage** groups allocated KiB on `/var/opt` by tool
version, app UID (including encrypted driver copies), saved logs, deploy
work, boot reserve, retained packages, snapshots, home backups, archived
UIDs and iDrive 8 queue and trash. A UID without an app name has no
matching registry entry. The report omits driver names and private files
inside app homes. It measures the visible encrypted homes once, skipping
their backing directories and unrelated driver data.

Both scans run on request. They skip symlinks and other mounts and count
hard links once, visiting kept packages before snapshots. The totals
exclude filesystem overhead, hidden files under mounts and open deleted
files. Each scan flags partial results on read errors or at the limits of
5 seconds, 200,000 entries, 1,024 groups or 48 nested directories.

**Wi-Fi power** is read from this boot's journal (`journalctl -b -o
short-precise`) as the report is taken, line by line, within the report's
25 s: the car's devicemanager switches the car's Wi-Fi off, and keeps it
off, when connman's Wi-Fi or P2P is not powered just after it powers them
on. It holds connman's lines that name a technology, power it on and off or
follow its radio's block, and its P2P group failures (the last 300); the
Wi-Fi driver's failures (Broadcom's and NXP's: a hung or crashed chip,
firmware that did not load, commands that timed out) from the kernel's
journal, else `dmesg`, the first 50 and the last 50 with how many were left
out between, since once the chip is down the driver repeats a line for every
command; and the uplink's lines about taking and giving back the car's Wi-Fi
(the last 200). Each is matched from the start of the message and names no
network. A part that cannot be read says why.

The app UID section uses the last available deploy status, which may be
older than the process samples. With a deploy tool that reports the sample
time, compare timestamps before comparing two inventories. Each registered
uid names its app or lists every claimant as a duplicate. Held uids have
quota usage without a corresponding registry entry. The name comes from
the home's package, with `source_tmp` for an unfinished install and `?`
when the name is unknown. A held uid can still be in use. Reading the
log triggers no cleanup. Usage statistics receive only the pool counts.

#### App slots

On the phone page, **Settings → App slots** lists unregistered homes
from the inventory. **Preview** reads the current files and quotas.
It can refuse a home even when it appears in the list. **Schedule recovery**
confirms the exact preview for one home. The owner can cancel a pending
request, including one deferred by safe mode. If an interruption or an
error leaves a partial archive, the service checks the saved plan again
at the next normal start. Canceling stops retries and keeps archived files
in place.

Recovery supports iDrive 7's 12203–12450 pool on encrypted public and
personal storage. The active installation must have its own UID, a
provisioning record and a matching UID map. Both package sources must
identify the same app. The updater skips Store apps, unfinished installs,
recent files, unknown owners, pending updates, conflicting registrations,
open files and unexplained quota use. It never rewrites the registry.

At the next boot, `mgu-uid-recovery.service` checks the selection again
before MainApp starts. Each driver copy and the public home move into a
private `.mgu-archive-<uid>-<key>` directory beside the original. Each
archive keeps the original tree and an `owners.json` manifest identifying
the files and directories whose owner changes to root to release the UID.
The files stay on their encrypted volumes. Recovery frees an app slot,
not disk space. There is no automatic archive expiry or restore action.
The service clears quota only after the UID owns no more files and checks
that the quota entry is gone. The phone page shows the last result.

The process and thread tables include app IDs where MainApp's registry
identifies the uid. The thread table shows up to 60 threads in order of time
spent ready to run but waiting for a CPU. It samples Linux `schedstat`
around the CPU measurement, only on request. A wait of zero can also mean
that the kernel does not track it. Time blocked on I/O or locks is excluded.

To keep the lead-up to a wireless reconnect when the journal rolls over,
the updater keeps four histories in RAM, up to 512 entries each. It checks
wireless interfaces every two seconds and records their names, interface
indices, states, radios, radio software and hardware blocks and system load
on changes, after sleep and every 30 seconds. A second history follows
selected connectivity and sleep services and relevant kernel messages.
A third keeps Wi-Fi power events separately so bursts of route changes
cannot displace them. Restarting the updater clears the histories. It can
recover some recent events from this boot's journal.

The fourth history samples CPU usage every two seconds and, where available,
the main display's `tHMI_App` thread. Run and runnable wait are totals over
each interval. The sampler skips the interval spanning sleep and starts
fresh counters when the thread restarts.

### Saved logs

The Store's **Save logs** (`logs-save`) writes one archive of what Download
all logs holds (the updater's state, its log, each component's journal,
`journal` and `system`), built by the updater, to `saved_logs`
(`/var/opt/mgu-updater/logs`, root only): `mgu-logs-<n>-<UTC time>.txt.gz`,
gzip, 0600. It is written only then. `<n>` goes up by one with each archive,
and orders them: the unit's clock can be wrong. Of the archives the newest 5
are kept, the older removed as a new one is written. The state's
`savedLogs` lists them, newest first, and `logsSave` says how the last save
went. The phone page downloads one by its name (`logs-read`), only one that
`savedLogs` lists.

Safe mode, the running install and GitHub sign-in show above them.
Restart head unit and Phone access itself are only in the Store. Off by
default; the Store turns it on and off and shows its QR code.

It listens on port `web_port` (8470), only while it is on:

- on the car's Wi-Fi (`web_iface`, `172.16.222.97`), which wireless CarPlay
  and Android Auto join;
- on the uplink's address, to the uplink's router alone, while
  mgu-uplink's `status.json` says it lets the router in on that port
  (`pagePort`): on a phone's hotspot or USB tethering the router is the
  phone itself, which reaches the car there whatever CarPlay or Android
  Auto do with the car's Wi-Fi.

The page's server is `mgu-updaterd web-serve`, which the updater starts
as `web_uid`:`web_gid` with no other groups while the page is on.

The QR code carries the uplink's address while the uplink is a phone or
Wi-Fi, else the car's Wi-Fi's. It carries a new access token each time the
page is turned on and at each start of the updater; without it the page
says *Scan the code in the Store*.

## Usage statistics

Once a UTC day, after a check that read a network source, the updater
sends one anonymous ping to `stats_url`: one HTTPS POST through the fetch
uid, 10 s at most, never tried again. Whatever happens to it changes
nothing else, and a day whose ping did not get through is tried at the
next check. The Store's switch (`stats`, below) turns it off; off, nothing
is sent and what waited is dropped. An empty `stats_url` sends nothing.

```json
{ "v": 1, "hmi": "ID7", "hw": "mgu-high", "istep": "P18_23w44.2",
  "versions": { "store": { "v": "0.9.41", "src": "robertnisipeanu/mgu-store" }, "updater": { "v": "0.8.52", "src": "installer" },
    "deploy": { "v": "0.8.27", "src": "robertnisipeanu/mgu-store" }, "render": { "v": "0.6.16", "src": "robertnisipeanu/mgu-store" },
    "uplink": { "v": "0.7.13", "src": "robertnisipeanu/mgu-store" } },
  "apps": [ { "id": "doom", "v": "1.0.1", "src": "cauliflowermossgrape/idrive7-apps" } ],
  "sources": [ "robertnisipeanu/mgu-store", "cauliflowermossgrape/idrive7-apps" ],
  "events": { "installed": [ { "id": "doom", "src": "cauliflowermossgrape/idrive7-apps" } ],
    "failed": [ { "id": "gauges", "reason": "HTTP 404 for gauges-1.2.0.tgz" } ], "sources_added": [], "sources_removed": [] },
  "storage": { "life_a": 1, "life_b": 2, "pre_eol": 1, "written_mb": 1030, "trim_mb": 480, "hdd_mb": 755, "usb_mb": 2100, "hours": 3.5,
    "writes": [ { "id": "doom", "src": "cauliflowermossgrape/idrive7-apps", "mb": 12, "emmc": 12, "hdd": 0, "usb": 0 },
      { "id": "mgu-updater", "src": "robertnisipeanu/mgu-store", "mb": 9, "emmc": 8, "hdd": 0, "usb": 0 } ], "other_mb": 1188 },
  "first_this_month": true, "first_ever": false, "new_install": false,
  "mainapp": { "release": "8.3.2", "fingerprint": "2e27c95456f542e6", "app_privacy": "1.7.7", "state": "patched",
    "edits": { "crash-gate": "applied", "package-source": "applied", "update-availability-sweep": "skipped" } },
  "uids": { "size": 100, "free": 12, "held": 3, "held_ours": 2 },
  "patches": [ { "tool": "waze-on-cluster", "v": "0.16.2", "src": "robertnisipeanu/idrive-apps", "target": "carplay",
    "target_v": "22.28.3", "build": "5de62156575d7373", "patchable": true,
    "edits": { "variant": "applied", "sink": "applied", "selfstart": "applied", "res": "applied", "mapurl": "applied", "showui": "skipped" },
    "reasons": { "showui": "ShowUI URL: not applicable (the build adds carplay.conf's SHOW_UI_OPTIONS to it)" } } ] }
```

- `first_ever`: no ping has got through before. `new_install`: also, the
  updater's state folder is under a day old (the oldest modification time
  among its entries, read only), so the Store was installed within the
  last day.
- `hw` and `istep`: the hardware variant and build train of the
  firmware string (`unit.firmware`), each left out when it has none; a
  train's single letter is left out (`D_19w31.3`: `19w31.3`).
- `versions`: each with its source, `src`: the public repo it was
  installed from, or `installer` when an installer put it there. A
  component from any other source is left out.
- `apps` and `sources`: only GitHub sources whose repo said it is public
  when read, and what was installed from them (also from a stick's copy
  of one) while the source lists it. A source that needs a sign-in, an
  https catalog, a folder and any other stick are never named, nor
  anything installed from them.
- `events`: first installs and failures since the last ping that got
  through, kept in `state/stats.json`. `installed`, at most 50, is written
  when it changes. `failed`, at most 10 (past that the oldest failure of the
  car's connection goes, or else the oldest), is each failed install or update,
  updater version not kept, Store version rolled back and install or
  check that failed at the head unit's start, with its error as `reason`:
  the names of other sources and the proxy, e-mail addresses, GitHub
  tokens, MAC and IP addresses, anything shaped like a VIN, a stick's name
  and a URL's query taken out; printable ASCII, at most 400 bytes. It is
  saved with the file's next write, and at once for an updater version not
  kept. `sources_added` and `sources_removed` compare the sources with the
  last ping's.
- `mainapp`: app-privacy's check of MainApp's bundles: `release`, the
  MainApp release whose edits they take (null on a mismatch),
  `fingerprint`, its stock bundles' fingerprint (the same on every head
  unit with that MainApp), `app_privacy`, the tool's version, `state`
  (`patched`, `unpatched` or `mismatch`) and `edits`, a fixed code per
  edit id: `applied`, `unapplied` (it fits, the bundles do not carry
  it), `skipped` (an optional edit whose anchor MainApp lacks),
  `refused` or `other`, never the edit's anchor or a path. Left out
  without app-privacy; each part left out when the tool's version does
  not give it, and `edits` when the check names none.
- `uids`: MainApp's app uid pool, from the deploy tool's `status`: its
  `size`, the `free` uids, those `held` by no app, and of those the ones
  `held_ours` by homes of the Store's apps. Left out when the deploy
  tool does not give them (a deploy tool before 0.8.24, or one that
  cannot read MainApp's uid range or the quota report).
- `patches`: what the tools that patch a head-unit program in memory say
  of the builds they read, one entry per program, at most 8. A tool from
  a public source (the same as `apps`) keeps a report of its own version
  in `/run/mgu-patches/<id>.json` (`patch_reports`, tmpfs):
  `{"tool": <id>, "v": <its version>, "targets": [...]}`, each target
  `{target, target_v, build, patchable, edits, reasons}`. Each entry: the
  tool, its version and source, `target`, the program, `target_v`, its
  version (left out when the tool cannot tell it), `build`, a fingerprint
  of its build (16 hex digits of its build-id or SHA-256, the same on
  every head unit with that build), `patchable`, whether the patch applies
  to it, and `edits`, a fixed code per edit: `applied`, `skipped` (an
  optional edit the build lacks), `refused` or `other`, with `reasons`,
  the reason for each edit not applied, printable ASCII, at most 160
  bytes, cleaned like a failure's. A report of another version, or from
  any other source, is not read; a target with any field off its schema is
  left out, the rest of the report sent. Left out without a report: a
  tool that keeps none sends nothing.
- `storage`: the eMMC's wear and what was written to each disk, left out
  when it has none of its fields.
  - `life_a`, `life_b`, `pre_eol`: the life-time estimates the eMMC
    reports (`/sys/block/mmcblk0/device/life_time` and `pre_eol_info`:
    EXT_CSD's `DEVICE_LIFE_TIME_EST_TYP_A` and `_B`, 1 for 0–10 % of its
    rated life used up to 10 for 90–100 % and 11 past it, 0 when not
    given; `PRE_EOL_INFO`, 1 normal, 2 warning, 3 urgent), each an
    integer 0–255 as the device gives it, left out when its file is
    missing.
  - `written_mb`, `hdd_mb`, `usb_mb`, `hours`, `writes` and `other_mb`
    come together, once the unit has been sampled since the last ping
    that got through (or since the statistics were on). The MB (10⁶
    bytes, rounded) written since then (`/proc/diskstats`, whole disks):
    `written_mb` to the eMMC (mmcblk0), left out when the unit gives no
    count for it; `usb_mb` to USB drives (`sd` disks on the USB bus) and
    `hdd_mb` to the HDD (any other `sd` disk), each left out
    when no such disk was there. A USB drive plugged in counts from
    then. `trim_mb`: the MB of `written_mb` that were trims, sent with
    it unless a sample since could not tell them. The head unit's
    kernel counts a trim (the blocks of a file deleted or cut short on
    `/var/opt`, mounted with `discard`) as sectors written; what every
    disk counted beyond the sectors of data written (`/proc/vmstat`'s
    `pgpgout`) is trims, counted for the eMMC and sent between 0 and
    `written_mb`. A disk on top of others (one with `slaves`) and one
    in memory (`zram`, `ram`) are left out of that sum. `hours`: the time awake that covers, to a tenth (not the time
    the unit slept).
  - `writes`: the MB each component's processes wrote since then
    (`/proc/<pid>/io`'s `write_bytes`: what they caused to be written to
    any disk), the largest first, at most 50, each at least 1 MB, with
    `emmc`, `hdd` and `usb`: the MB of it that went to each kind of disk,
    each rounded, together at most `mb`; the rest went to a disk not
    known. A process that
    ends counts once, what it wrote after the last sample for the
    process that waited for it. The kernel does not say which disk a
    process wrote to: a component's process that wrote since the last
    sample has the files it holds open for writing looked at
    (`/proc/<pid>/fd` and `fdinfo`, the disk under each file's mount;
    for `/var/opt/public` and `/var/opt/personal`, ecryptfs, the disk
    under it). What it wrote goes to the one kind of disk they are on,
    or, on more than one, by how far each kind's files moved since the
    last sample (a file opened since by its position, at most what the
    process wrote); with none open, to the kind the component last wrote
    to alone.
    Named, by `{id, src}`, only what `versions` and `apps` may name: the
    Store's own components and what public sources installed. An app is
    its uid's processes, a tool those of its systemd units (the deploy
    tool's runs and builds are the updater's). `other_mb`: the rest,
    rounded: the other processes (BMW's and those of any other source),
    components past the 50 or under 1 MB, those no longer named, and the
    smallest of a ping over 8 KB (below).
  - Sampled once a minute while the statistics are on: each process's
    `io` and `stat`, and its `status` and `cgroup` when it is new, about
    20 ms of CPU for 250 processes; the open files only of a named
    component's processes that wrote since the last sample, sockets and
    pipes passed over by their link, and `mountinfo` only when one of
    them has a file to place. After a restart of the updater
    within the same boot the processes count from its first sample. The
    counts are kept in `state/stats.json` every 5 minutes; off drops
    them.
- At most 8 KB: a longer body counts the smallest of `storage.writes`
  in `other_mb`, then leaves out the entries of `patches` (the last
  first), `mainapp.edits`, then `mainapp`, then `uids`; one still longer
  is not sent.
- No id of the car or the install is sent. The ping goes through the
  proxy when one is set.

## Configuration

`updater.conf` (in the version folder) holds the defaults; `/var/opt/mgu-updater/updater.local.conf` overrides any key but
`store_app` (the Store this version is made for; a fork's Store installs as a copy beside it, "The secret") and
survives updates.

**Log.** Every line the daemon logs goes to the journal and, with its UTC
time, to `log_file` (`/tmp/mgu-updater.log`; past 128 KiB it moves to
`mgu-updater.log.1`): each source read, each install's phases, a build's
output as `build <id>: …` lines, and the deploy tool's output as `deploy:
…` lines.

## The socket

`/dev/shm/mgu-updater/updater.sock`, `0660 root:tm_oap_app` (every OAP app
has that group). One JSON object per line. The daemon sends the full state
on connect (with the client's first request, or after 1 s without one; a
`hello` first gets it once, in its language), after each request, and
whenever it changes (at most every
250 ms). A client whose `hello` names a `language` gets each component's
`texts` in that language and its base language only; one whose `hello` has
`"progress": true` gets a download's progress as
`{"type":"progress","busy":{…}}` between states (the state's `busy`):

```json
{ "type": "state", "updater": { "version": "0.4.0" }, "online": true, "privacy": "patched",
  "unit": { "hmi": "ID7", "firmware": "BMW MGU P18_23w44.2-1-3 mgu-high" },
  "allProviders": { "renderer": [ { "id": "mgu-render", "version": "0.2.0" }, { "id": "mgu-renderd", "version": "1.1.2" } ] },
  "providers": { "renderer": { "id": "mgu-render", "version": "0.2.0" } },
  "catalog": { "commit": "…", "checkedAt": 1792620000000, "checking": false, "error": null },
  "sources": [ { "id": "idrive7-apps", "type": "github", "label": "cauliflowermossgrape/idrive7-apps", "name": null,
    "builtin": false, "usb": false, "channel": "branch:main", "status": "ok", "error": null,
    "auth": { "kind": "github", "token": "3f9a01c2", "login": "someone" }, "checkedAt": 1792620000000, "components": 7 } ],
  "tokens": [ { "id": "3f9a01c2", "kind": "github", "label": "someone", "login": "someone",
    "addedAt": 1792610000000, "rejected": false, "usedBy": ["mgu-store", "idrive7-apps"] } ],
  "signin": true, "signinApp": { "installUrl": "https://github.com/apps/mgu-store/installations/new" },
  "login": { "url": "https://github.com/login/device", "code": "ABCD-1234",
    "expiresAt": 1792620900000, "status": "pending", "error": null },
  "web": { "enabled": false, "urls": [], "error": null },
  "proxy": { "on": true, "kind": "socks5", "address": "192.168.8.1:7891", "auth": false, "error": null },
  "uplink": { "device": { "kind": "wifi", "name": "Phone" }, "state": "online", "error": null, "preferred": "wifi",
    "wifi": { "enabled": true, "link": "online", "ssid": "Phone", "ip": "172.20.10.2", "signal": -45, "networks": [ … ],
      "saved": [ "Phone" ], "scanning": false, "error": null } },
  "busy": { "id": "doom", "phase": "download", "progress": 524288, "total": 2080457 },
  "rebooting": false, "rebootError": null, "safeMode": null,
  "offers": [ { "id": "acme_radar", "kind": "app", "title": "Radar", "description": "…", "texts": null, "author": "Acme",
    "icon": null, "mguHmi": ["ID7"], "compat": "yes", "buyUrl": "https://example.com/buy/acme_radar", "status": null,
    "source": "s-3f9a", "from": "https://example.org/repo/catalog.json" } ],
  "components": [ { "id": "doom", "kind": "app", "title": "DOOM", "version": "1.0.1",
    "installed": "1.0.0", "size": 2080457, "status": "update", "source": "idrive7-apps",
    "build": null, "optional": false, "uninstallable": true, "revision": null,
    "description": "…", "texts": { "de": { "title": "DOOM", "description": "…" } }, "author": "…",
    "icon": "/var/opt/mgu-updater/state/icons/…png",
    "mguHmi": ["ID7"], "compat": "yes", "provides": null, "service": null,
    "listedId": null, "from": "cauliflowermossgrape/idrive7-apps", "installAs": "doom", "blocked": null, "pendingReboot": false, "problem": null, "repair": null, "nextStart": null, "queued": false, "cancellable": false,
    "previous": null, "requiredAlone": [], "error": null } ] }
```

- `components`: each source's component of an id ("Ids"). `id` is the
  row's id (requests and `busy` name it), `listedId` the id its source
  lists when `id` is another, `installAs` the id it is or would be
  installed under, `blocked` why it cannot be installed (else null).
  `status` is `installed`, `update`, `available` or `newer` (a local build
  ahead of its source); `build` is `"unit"` for what is built on the unit;
  `revision` the short commit a branch would install; `size` null where the
  source states none; `icon` the kept icon's path, or null; `texts` the
  title and description in other languages, by the Store's language code
  (`de`, `pt-BR`, `zh-TW`), else null; `source` null for an installed
  component without an origin; `from` its source's repo or URL, also
  once that source is removed.
- `pendingReboot`: the change takes effect at the next start of the head
  unit; `nextStart` `install` or `remove` for an iDrive 8 app change queued
  for then (else null).
- `queued`: a request for this component waits in the queue, or is under
  way with others while `busy` shows another of them;
  `cancellable`: one the owner asked for, which `cancel` takes off it.
- `problem`: what an installed tool says is wrong (the `problem` of its
  `/var/opt/<id>/status.json`), else `Not working: <repair>` for an
  installed component that does not work, else null. `repair`: why it does
  not work until it is set up again (after a firmware update), else null.
  `needsSetup`: why its install step waits for Set up, else null.
- `tileHidden`: an installed app of ours whose tile does not show after an
  install restarted the app manager, until the next start of the head
  unit; else false.
- `previous`: the version Undo update returns to, else null.
- `requiredAlone`: of an installed app, the installed tools only it
  requires, which its removal may take along; else `[]`.
- `error`: why the last install, removal or start failed, else null.
- `unit`: the head unit (`hmi` `ID7`, `ID8` or null, `firmware` its build
  string), null until the deploy tool says. `allProviders`: the installed
  tools providing each capability; `providers`: the first of them each. A
  component's `mguHmi`, `compat` (`yes`, `no`, `unknown`), `provides` (its
  capability) and `service` (`renderer` or `tether` for a service package).
- `busy.phase`: `download`, `build`, `verify`, `install`, `uninstall`, or
  `check` (a tool the updater runs on); `busy.op`: `install`, `uninstall` or
  `rollback`.
- `sources`: stored ones in order, then USB media; `status` `ok`,
  `checking`, `error`, `auth-needed` or `offline`; `channel` a GitHub
  source's channel in use; `auth` the token that reads it (null: none);
  `error` of an `ok` source names the components and offers it left out;
  `codes` an https source's codes (`[{ "id", "last4", "ok", "status" }]`:
  `ok` the source's last answer for it: true, or false when it refused it
  or answered `codes` without it), null for other sources.
- `offers`: what each source lists without a download (docs/PUBLISHING.md,
  "Offers and codes"), with its `source`, `from` and kept `icon` as a
  component's; none whose id is installed, or a component the Store lists
  (for this head unit, or installed) has. Each id once: of several sources'
  offers, one for this head unit, then one with a `status`, then one from a
  source whose last finished read did not fail (no internet is no
  failure), then an https source's, then the
  first source's.
- `tokens`: the stored tokens, never their text; `usedBy` the sources each
  one reads, `rejected` when GitHub refuses it.
- `signin`: whether clients offer Sign in with GitHub; `signinApp` the App's
  install page, or null. `login`: the sign-in in progress (`pending`,
  `done`, `error`, `expired`), or null.
- `web`: the phone page's state. `proxy`: the proxy setting (`on`, `kind`
  `http` or `socks5`, `address` host:port, `auth` whether it has a user name
  or password, never shown, and `error`).
- `uplink`: the uplink's `status.json` (native/mgu-uplink/README.md), null
  while the uplink does not run.
- `catalog`: the sources as one line: `checking` while any is read, `error`
  the first source that failed.
- `capacity` reports storage on the updater state volume. `available`, `used`
  and `reserved` are bytes. `filesFree` counts free inodes where supported.
  `lowSpace` and `lowFiles` warn below twice the respective install reserves.
  `capacity.system` gives the same readings for `/` with its own thresholds
  of 10 MiB and 128 free inodes.
  `uids` gives the last known app ID counts (same fields as in the usage
  statistics). Unavailable readings are omitted. These local readings work
  with statistics sharing off.
- `mainappGuard`: why app changes wait for the next start of the head unit,
  else null.
- `privacy`: app-privacy's state (`patched`, `restart-needed`, `unpatched`,
  `mismatch`, `unknown`, or `null` without the tool, and while a change of it
  waits for the next start of the head unit).
- `savedLogs`: the saved log archives, newest first (`[{ "name", "size" }]`);
  `logsSave`: the last Save logs since the updater started, `{ "status":
  "saving" }`, `{ "status": "saved", "name" }` or `{ "status": "error",
  "error" }`, else null ("Saved logs").
- `rebooting`, `rebootError`: "Restarting the head unit". `safeMode`:
  `{ "at", "reason" }` while the deploy tool's safe mode keeps our tools off
  (deploy/README.md, "Safe mode"), else null.

Requests: `{"op":"status"}`, `{"op":"check"}`, `{"op":"install","id"}`
(with its missing requirements first), from any app. `{"op":"check","open":true}`
(the Store opening) reads the sources and keeps the deploy tool's last
answer.

An install of `mgu-updater` can request `"notifyHandover":true`. The
updater echoes that field in its reply and sends `{"type":"handover"}`
before yielding to the installed version. A disconnect alone does not
confirm the handover.
`{"op":"hello","id","version","language"?,"progress"?}` (no answer): a
client says what it is; a `language` other than the one it named before
sends it the state again.
**Privileged** ones carry `"secret"`:

| Request | Does |
|---|---|
| `{"op":"reboot"}` | restarts the head unit ("Restarting the head unit") |
| `{"op":"safe-mode-off"}` | Leave safe mode; refused while an install runs or waits. The tools start at the next start of the head unit |
| `{"op":"uninstall","id","tools"?}` | removes an `uninstallable` component (every app but the Store); then each of `tools`, which must be among the app row's `requiredAlone` |
| `{"op":"setup","id"}` | Set up: a tool whose row has `needsSetup` set up again with its install step |
| `{"op":"cancel","id"}`, `{"op":"cancel","all":true}` | takes the `cancellable` requests waiting for that component (or every one) off the queue, with the queued installs that need one of them and the tool removals queued with one; the running one goes on |
| `{"op":"rollback","id"}` | Undo update: a component whose row has `previous` back to that version |
| `{"op":"source-add","type":"github","repo":"o/r","channel"?}`, `{"op":"source-add","type":"https","url"}` | adds a source (id: a removed source's of the same repo or URL, else `<owner>_<repo>` lowercased, else `s-<hex>`) and reads it |
| `{"op":"source-edit","id","name"?,"type"?,…}` | a stored source's (not the built-in one's) `name` (`""`: none) and, with its `type`, where it is read (the fields of `source-add`; another type is refused). A new channel is read at once. Another address makes it a new source, with an id of its own, in its place; refused while anything is recorded as installed from the source or an install from it waits, so an installed app always shows where it came from, and while it has codes |
| `{"op":"source-probe","repo":"o/r","id"?}` | `{"type":"probe","repo",status}`: what a GitHub repo can be added on. `ok` with `name` (the repo as GitHub spells it), `releases` (it has a release), `tags` (an x.y.z tag), `defaultBranch`, `branches` (at most 300) and `more` (there are more); `auth-needed`, `offline`, `rate-limited`, or `error` with `error`. A repo that is already a source other than `id` is refused |
| `{"op":"source-remove","id"}` | removes a source (not the built-in one); what it installed keeps it as its origin |
| `{"op":"token-add","token","label"?}` | stores a token GitHub accepts, labelled (else with its account), and reads the sources that need one |
| `{"op":"token-remove","id"}` | removes a token; its sources are read with another one, else need one |
| `{"op":"code-add","source","code"}` | adds a code to an https source ("Codes"); refused with the source's status when it does not take it |
| `{"op":"code-remove","source","id"}` | removes an https source's code and reads the source again |
| `{"op":"login-start"}`, `{"op":"login-cancel"}` | GitHub sign-in, which adds a token |
| `{"op":"dns-set","server"}` | `network`, `google`, `cloudflare`, `quad9` or an IPv4 address, reported as `uplink.dns` |
| `{"op":"dns-test"}` | test the current resolver (`dnsTest` is `checking` while busy, briefly `connected` on success) |
| `{"op":"proxy-set","url"}` | the proxy downloads go through (`""`: none), kept in `updater.local.conf`; the sources are read again |
| `{"op":"web","enable":true\|false}` | the phone page on or off, kept across restarts |
| `{"op":"stats","on":true\|false}` | usage statistics on or off (off drops what waits to be sent). The state's `stats`: `{ "on" }`, `null` without a `stats_url` |
| `{"op":"logs","unit","lines"}` | `{"type":"logs","unit","text"}`: a journal (the updater's, the uplink's, the renderer's and the deploy tool's units; 1–1000 lines), or the phone page's `journal` or `system` ("Phone page") |
| `{"op":"logs-save"}` | Save logs: an archive of the logs, written to `saved_logs`; the state's `logsSave` says how it went ("Saved logs") |
| `{"op":"logs-read","name"}` | `{"type":"logs-file","name","data"}`: a saved archive (a `mgu-logs-<n>-<time>.txt.gz` file in `saved_logs`), base64 |
| `{"op":"uplink-prefer","kind"}` | the uplink's preferred connection: `wifi`, `usb`, `phone` (`""` for none) ("The uplink") |
| `{"op":"wifi-enable","on":true\|false}`, `{"op":"wifi-5ghz","on":true\|false}`, `{"op":"wifi-scan"}`, `{"op":"wifi-connect","ssid","psk"?}`, `{"op":"wifi-forget","ssid"}` | the uplink's Wi-Fi ("The uplink") |
| `{"op":"usb-phone","on":true\|false}` | phones over USB used by the uplink or left alone ("The uplink") |

The authenticated phone page uses `home-list`, `home-preview` (uid),
`home-queue` (uid and preview key) and `home-cancel` (pending key).
These requests return a `homes` reply or an error.

A refused request gets `{"type":"error","op",…,"error"}`; one without the
right secret, `"error":"forbidden"`. The direct answer to a request
(state, error or logs) carries the request's `"rid"`.

**The secret.** At each start the daemon writes a new random secret, as
the reader's own 0400 file, to the Store's data folder
(`<oap_root>/oap_<uid>/data/updater-secret`) and to `web_secret` for the
phone page. The Store's copies get it too: each `store_app` build a source
installed beside the Store under another id (`robertn_store2`, … "Ids"),
such as a fork's, and so does an app whose `package.json` says
`"mguStore": true` (docs/PUBLISHING.md, "Another Store"). Every OAP app can reach the socket; only these can change
sources or tokens, sign in, remove components, read journals or change the
uplink. When the partition or the Store's quota is full, the secret goes
over the file already there, so the Store can still remove apps to free
space. While the phone page is on, `web-url` beside `updater-secret` holds
its address with the access token, for the Store's QR code.

`js/client.js` is the client (the Store bundles it; the privileged
requests take the secret as `opts.secret` or `setSecret()`).

### The uplink

The Store talks to the updater only; the updater relays `uplink-prefer`,
`usb-phone`, `wifi-enable`, `wifi-5ghz`, `wifi-scan`, `wifi-connect` and
`wifi-forget` to the uplink's requests socket (`uplink_ctl`,
`/run/mgu-uplink/ctl.sock`), never with the secret. A network name is 1 to
32 bytes, a password 8 to 63 printable ASCII characters or none. The answer
is the state once the uplink took it, else an error with the uplink's
reason, `needs mgu-uplink 0.7.0 or newer, running`, or `the uplink gave no
answer`. The log never names the password.

## Command line

```sh
/var/opt/mgu-updater/current/mgu-updaterd status [--json]
/var/opt/mgu-updater/current/mgu-updaterd check
/var/opt/mgu-updater/current/mgu-updaterd install <id>
```

`node updater.js <command>` (`js/shim.js`) runs the same, for the installers
and supervisors of earlier versions that start the updater that way.

## Files

```
bin/mgu-updater          supervisor, the service's main process: runs mgu-updaterd
                         (a version without one: its updater.js under Node)
go/                      mgu-updaterd (make target), a static linux/amd64 program:
                         the daemon and command line (main.go, cli.go, serve.go,
                         updater*.go), the queued installs' packages (ahead.go), sources and their layouts (sources*.go,
                         catalog.go, tar.go), tokens, codes and sign-in (tokens.go,
                         codes.go, login.go), its uids (uids.go), builds (build.go),
                         usage statistics (stats.go, storage.go), and, as the fetch uid,
                         downloads (fetch.go, certs.go: certificates checked without
                         their dates; tunnel.go, dns.go) and a network build's proxy
                         (proxy.go)
js/shim.js               installed as updater.js: runs mgu-updaterd beside it
js/catalog.js, js/sources.js, js/tar.js
                         the catalog and stick layouts for release/ and deploy/'s tools
js/py/sitecustomize.py   a Python build's TLS (certificates checked without their dates) and gzip level
js/client.js             socket client (Store app)
go/webserve.go, go/web/  the phone page: its server (mgu-updaterd web-serve), page and script
go/sysreport.go          the phone page's system snapshot (go/wifipower.go: its Wi-Fi power part)
go/savedlogs.go          the Store's saved log archives
updater.conf             defaults
systemd/mgu-updater.service
component.json           the tool component (deploy tool format); its unit runs in safe mode
```

## Tests

```sh
sh test/run.sh                          # Node 8.16.2 in Docker, against go/'s test build
MGU_TEST_NODE_VERSION=8.9.4 sh test/run.sh
sh test/run.sh --only 'kept answers,fetch'  # just these test_updater.js scenarios between edits
make test                               # go/: go vet, staticcheck, errcheck, unit tests under -race
```

They run offline, against a local HTTPS server standing in for GitHub and
a stand-in deploy tool.
