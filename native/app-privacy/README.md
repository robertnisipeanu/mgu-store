# app-privacy

Keeps this repository's apps off BMW's backend, and keeps their data and
installs through crashes. `oap-mainapp` (the Online Apps Platform manager
on the head unit) enumerates every app in its registry in several off-car
paths; the patch in this directory makes each of them skip local-only
apps. It also makes MainApp only restart a local-only app that crashed.
Genuine backend-delivered apps are reported, updated, diagnosed and
recovered as stock. It covers iDrive 7's MainApp 8.3.2,
8.2.10, 8.2.0, 8.1.1, 6.5.5 and 6.4.8 (`/usr/lib/oap-mainapp`) and iDrive 8's MainApp-21 9.3.4 and
9.2.15 (`/usr/lib/oap-mainapp21`).

## Which apps are local-only

Every app this repository builds says so itself: its `package.json`
carries `"mguLocalOnly": true`. `tools/oap_pack.js`, which every app build
packs with, stamps it into the staged tree before packing, so the marker
is inside every tgz we produce and lands in the installed `oap_<uid>/source/package.json`.

The patched manager decides at runtime, per app: it reads the app's
registry entry (`/var/opt/public/oap/oap_12201/data/apps/<appId>.json`)
for its uid and that app's installed `package.json` for the marker. An
app with no registry entry, which is every app MainApp is about to
install, is decided by its package in MainApp's preinstalled-apps folder
(`/usr/lib/oap-mainapp/preinstalled_apps/<appId>@<version>.tgz`, on
iDrive 8 `/usr/lib/oap-mainapp21/preinstalled_apps/`), the package
MainApp installs it from; so a fresh install skips the
repository version query too. An app without the marker, or whose files
cannot be read, is reported as stock. Nothing is registered at install
time; renaming an app or adding a new one needs no list change.

`/var/opt/public/oap/oap_12201/data/local-only-apps.json` (a JSON array of
appIds) marks an app installed from a build without the marker; the
deploy tool adds to it every app `custom_apps.json` lists that runs from
such a package.

## What is filtered

### iDrive 7

All sites are in `/usr/lib/oap-mainapp/src/main.js` and
`/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js` (on 6.5.5 and
6.4.8 `main.bundle.js` and `AppManagement.bundle.js`, which the
bytecode-loader stubs `main.js` and `AppManagement.js` run). The
platform analytics row applies to 8.3.2 and 8.2.10 only, the diagnostic
readout row to 8.3.2, 8.2.10 and 8.2.0. MainApp 8.1.1, 6.5.5 and 6.4.8
also have no update-availability sweep.

| Path | Site |
|---|---|
| Backend app inventory, `AppManagement_ff.getAllInstalledApps` → `AppManagementResult.getAllInstalledAppsResult` (joynr, domain `inf.apr`) | `AppManagementFfProviderImpl.getAllInstalledApps` (6.4.8: and `AppManagementProviderImpl.getAllInstalledApps`) |
| Backend-triggered update of every app | `AppManagementFfProviderImpl.updateAllApps` (6.4.8: and `AppManagementProviderImpl.updateAllApps`) |
| App-repository version queries (`GET <repo_url>/<appId>` with a `BMW-Vin` header) | `NpmPackageManager.getLatestAppVersion`; the sweeps in `AppManagementController.getAvailableUpdatesFromBackend` (8.2.10 and 8.2.0: `AppsAutoupdater._areUpdatesAvailable`), `AppsAutoupdater._performUpdate` and `MainApp._contextUpdateHandler` skip local-only apps as well |
| App-repository package downloads | `NpmPackageManager.download` (preinstalled folder only) |
| Platform analytics events carrying an app name (`APP_INSTALL`, `APP_CRASH`), forwarded via the CDC app | `AppManagementController.queuedRecursiveRetry`, `CorruptAppsHandler._tryRecoverApp` (with the crash recovery below); `APP_DOWNLOAD` and `APP_SIGNATURE_CHECK` fire only for app-repository downloads, which local-only apps never make |
| Corrupt-app reports (`appId`, version, VIN) | `CorruptAppsHandler._handleAsIrrecoverable`, `AppManager._reportCorruptApp` |
| Diagnostic readout `DiagOap.StatusOap` (`STAT_OAP_TEXT`: installation, crash and download status) | `DiagOapProvider` list building and crash-status persistence |

### iDrive 8

All sites are in `/usr/lib/oap-mainapp21/src/main.js` and
`/usr/lib/oap-mainapp21/src/AppManagement/AppManagement.js`:

| Path | Site |
|---|---|
| Backend app inventory and backend-triggered update of every app | `AppManagementFfProviderImpl.getAllInstalledApps`, `.updateAllApps` |
| App-repository version queries and package downloads, the predownload before a software update included | `NpmPackageManager.getLatestAppVersion`, `.getLatestAppVersionInfo`, `.download`; the sweeps in `AppManagementController.getAvailableUpdatesFromBackend`, `AppsAutoupdater.performUpdate` and `MainApp`'s user-triggered update skip local-only apps as well |
| Release notes request for updated apps | `AppReleaseNotesControl.downloadReleaseNotes` |
| Platform analytics events carrying an app name (`APP_INSTALL`, `APP_CRASH`, `APP_START`, `APP_STOP`) | `AppManagementController` install queue, `CorruptAppsHandler.tryRecoverApp`, `AnalyticsAppStartStopEvents` |
| Corrupt-app reports | `CorruptAppsHandler.handleAsIrrecoverable`, `AppManager.reportCorruptApp` |
| Diagnostic readout `DiagOap.StatusOap` | `DiagOapProvider21` lists (provisioning lists our apps as installable too) and crash-status persistence |

## Crash recovery

Stock MainApp handles each crash of an app (it exits on its own, is killed
for memory or CPU, or stops answering its heartbeat for a minute) with the
next step of a ladder, counted from MainApp's start: restart it; delete
its data and restart it; uninstall, reinstall and restart it; then block
it, delete its data, disable its tile and report it to the backend.
iDrive 8's MainApp-21 has its own ladder: restart it; reinstall it from
its package (a forced update); delete its data; then block it, disable
its tile and report it; every 48 hours it starts the count again and
lifts the block. MainApp-21 9.2.15 deletes its data again when it blocks
it, and its 48-hour reset lifts no block.

A local-only app is restarted on every crash instead. Its data stays, it
stays installed and its tile stays enabled. When it has been restarted 5
times in the last 10 minutes, the next crash leaves it stopped, with
MainApp logging `<appId> is local-only and was restarted 5 times in 10
minutes; left stopped until it is started again`: an app that crashes on
every start stops after a few tries. Opening it from its tile starts it
again, MainApp may start it again on its own (as it does an app it keeps
running), and the next boot starts it too. A restart that fails counts;
a death while the head unit shuts down does not (MainApp 6.4.8 restarts
an app then too, and that restart counts).

This is the same on both head units. Other apps keep the stock ladder.

The apps in this repository carry no analytics themselves: their bundles
link an oap-sdk closure without the analytics modules and declare no
`oapAnalytics` key, so the SDK's Countly channel cannot initialise.
`check-apps` below enforces that and the marker. `data/oap-sdk-analytics.json`
in stock apps is a local `{version}` marker for the install/update event.

## On the unit

`patch_mainapp.js` runs on the unit's Node 8 as root; the unit has no
Python. It ships as the `app-privacy` tool component (`component.json`,
the deploy tool's format; `"mguHmi": ["ID7", "ID8"]`), installed at
`/var/opt/app-privacy/current/patch_mainapp.js`, with `app-privacy.service`,
a boot oneshot ordered before `oapcontroller.service` that runs `boot`
(apply, always exit 0). While each bundle has the sha256 the record's
latest entry gives it, patched by this release, `boot` only hashes the
bundles; at a start with the bundles, the tool and its record unchanged
since, the unit runs no Node at all. When the bundles are replaced (a
software update that leaves `/etc` in place, a restored copy), the next
boot patches them again before MainApp starts. `/etc` is on the root filesystem: an update
that rewrites all of it removes the unit too, and the component has to be
installed again.

```sh
node patch_mainapp.js --version          # app-privacy 1.7.1
node patch_mainapp.js check [--json]     # 0 patched, 1 unpatched, 2 mismatch
node patch_mainapp.js apply [--json]     # 0 patched, 2 refused, 1 write error
node patch_mainapp.js revert [--json]    # 0 unpatched, 2 refused, 1 write error
```

`--record PATH` writes the record (see "Record") to PATH.

The tool patches the MainApp oapcontroller starts: MainApp-21 when the
kernel command line says `hwgen=21` or later, else iDrive 7's MainApp.
`--unit ID7|ID8` names it instead. `--main PATH` / `--appmanagement PATH`
override the bundle paths. `apply`
and `revert` are idempotent and prepare both files before writing either;
which edits they make is set out in "Required and optional edits" below.
`revert` removes exactly the edits the bundles carry and keeps any other
change to the files. Bundles that carry an earlier release's edits count as
unpatched (`patchedBy` names that release): `apply` replaces those edits
with this release's in the same write, and `revert` removes them. A bundle on the read-only root filesystem is written with `/`
remounted read-write for the write only; a file bind-mounted over a bundle
path is written in place. With `--json`, the last stdout line is
`{"version","command","state","changed","files":[...],"edits":[...],"skipped":[...],"restartNeeded","unit","mainapp","mainappVersion","fingerprint"}`;
`mainapp` names the MainApp release whose edits the bundles take (`8.3.2`,
`8.2.10`, `8.2.0`, `8.1.1`, `6.5.5`, `6.4.8`, on iDrive 8 `9.3.4`, `9.2.15`; null on a mismatch; when releases share edits, a bundle carrying no stock fingerprint takes the first release's name),
`mainappVersion` the installed MainApp's own version, `fingerprint` its
stock bundles (the same patched or not). `edits` holds every edit's
result (see "Record"), `skipped` the ids of the optional ones left out;
`check --json` adds `record`, the whole record. On iDrive 8 `changed` and `restartNeeded` are always false, since
MainApp-21 is not to be bounced for this patch, whoever runs the tool;
`nextStart` is true while the running MainApp-21 has not loaded the
bundles as they are now.

An update on iDrive 7 waits for the next start of the head unit when the
running MainApp has the patch of the release before; `check --json` then
says `nextStart`. Otherwise installing or updating the component writes the new release's patch at
once: the installer runs `apply --json` and, on iDrive 7, bounces MainApp
when it reports `changed` or `restartNeeded` (INTEGRATION.md §3). On
iDrive 8 MainApp-21 is not bounced: the patch takes effect at the next
start of the head unit, the start that also installs queued apps.
`app-privacy.service` is not restarted; it runs the new release from the
next boot on.

MainApp loads the bundles when it starts. `restartNeeded` is true while a
running MainApp started before the bundles were last written; on
iDrive 7 bounce MainApp's node child then (kill it; `oapcontroller`
respawns it), on iDrive 8 it loads them at the next start. Never
stop or restart `oapcontroller` itself: it is not in recmgr's restart
list, and stopping it reboots the unit.

[INTEGRATION.md](INTEGRATION.md) is the contract for installers.

## Required and optional edits

Each edit has an id, the same for its counterpart in every MainApp
release. Required edits are the ones our apps cannot install, run or keep
their data safely without:

| id | iDrive 7 | iDrive 8 | Without it |
|---|---|---|---|
| `crash-gate` | yes | yes | MainApp's crash ladder deletes the app's data at its second crash (iDrive 7) or third (iDrive 8), then reinstalls or disables it |
| `crash-count` | yes | yes | an app that crashes on every start is restarted for ever instead of being left stopped after 5 restarts in 10 minutes |
| `package-source` | yes | yes | when our app's package is not in the preinstalled folder, or the app repository lists a newer package under the app's name, MainApp installs the repository's package instead of ours |
| `keychain-time` | yes | (none) | an install whose keychain takes longer than 35 s fails (`CertificateManager did not create the app's keychain (killed after 35 s)`) |

Every other edit is optional: it keeps our apps out of a backend report or
query (inventory, update-all, update-availability sweeps, repository version
queries, release notes, analytics events, corrupt-app reports, diagnostic
readout), or it is one of MainApp's own fixes below. With all of them left
out, our apps install from the Store and start on both head units. A
predicate copy (`helper:<module>`) goes in only with an edit that calls
it, and is required when a required edit calls it.

`apply` and `boot` apply them by these rules, and `check` reports by them:

- every required edit's anchor must occur exactly as often as expected,
  or the bundles are refused with nothing written (exit 2, `mismatch`);
- an optional edit whose anchor does not occur at all is left out
  (`skipped-not-found`), and so is one whose predicate copy's anchor does
  not occur; the rest is applied and the bundles count as `patched`;
- any anchor that occurs more often than expected, or less but at least
  once, refuses everything, also when another release's edit for the same
  site is the one left out;
- the bundles take the edits of the known MainApp release that fit them
  with the fewest left out, the newest on a tie. So does a MainApp release
  this tool does not know; its required edits must still fit exactly.

## MainApp's own fixes

Three optional edits fix how MainApp keeps its registry and frees an app's
uid, for every app, ours or not. Each runs MainApp's own code instead on
any error. Like every optional edit, each goes in wherever its anchor
fits: all three on MainApp 8.3.2, 8.2.10, 8.2.0 and 8.1.1 (the
provisioning fallback's copy of `main.js` included) and on MainApp-21
9.3.4; `pkg-folder-retry` and `fresh-install-cleanup` on 6.4.8, whose
registry writes take another path; on 6.5.5 each where its code matches
8.1.1's; none on 9.2.15.

| id | Without it |
|---|---|
| `atomic-registry-write` | MainApp writes an app's registry entry (`data/apps/<appId>.json`) and its other files under `/var/opt/public/oap/oap_12201/data/` in place: a power cut, or MainApp being killed, during the write leaves the file empty or cut short, and at the next start MainApp drops the app and installs it again under a new uid, keeping the old home and its uid for good. With it, MainApp writes a new `<file>.mgu-tmp` beside the file, syncs it to flash and renames it over the file, so the file is always either the old one or the new one, with the same owner, mode and ACL. When the temporary file cannot be written (a full disk or quota, any other error), MainApp writes the file in place as it always did. The first write in a folder after MainApp starts removes the `.mgu-tmp` files a cut-short write left there. |
| `pkg-folder-retry` | When MainApp cannot remove an app's home (`oap_<uid>`) because the app made a folder only it may enter, it deletes the app's own files as the app and then reports the uninstall failed, so the uid is never freed. With it, MainApp removes the home again after deleting the app's files: the uninstall goes on to free the uid, its disk space and its trigger_service permissions. On 9.3.4 it is in both bundles. |
| `fresh-install-cleanup` | When an install of a new app fails, MainApp removes its home without deleting the app's own files first, and a home it cannot remove keeps its uid. With it, the cleanup removes the home as an uninstall does (with `pkg-folder-retry`) and frees the uid once the home is gone. |

### Interrupted BMW updates

On MainApp 8.3.2, 8.2.10 and 8.2.0 the `update-home-*` edits apply as
one group. Before MainApp removes a registration for an update, the
worker records the app, UID and directory identities in a private
`.mgu-update-<id>` file in the manager's data folder. This also covers a
rebuild from installed source. The next install of that app checks the
record before asking for a free UID, even if the worker restarts during
the same boot. A matching home keeps its data, settings, security files,
share and driver profiles while MainApp installs and registers the package.
A conflicting registration or UID mapping stops the retry.

If the home is incomplete or has changed, MainApp can install into an
unused slot. If staging fails in the original home, MainApp tries a fresh
slot once. Network and package size errors reset the attempt count. Other
errors allow one immediate retry, giving a matching home a second chance.
After two failed or interrupted attempts MainApp prefers a fresh slot
but can still resume an intact home when none is free.
A fresh install leaves the old data in place and starts with default
settings. With an unusable home and no free slot, the app cannot install.

Registration or explicit removal clears the
record. Store apps use the deploy tool's own update recovery.

A staging error during an update stops the install before it can fall back
to a full uninstall. A failed fresh install releases its own UID after
cleanup even when the package exceeds its disk limit.

## Record

After every `apply`, `check` and `revert` of the unit's own bundles, and
every `boot` that does not find them as the latest entry records them
patched by this release, the tool writes `/var/opt/app-privacy/edit-record.json`:

```json
{ "latest": [ { "time": "2026-11-01T10:24:19.000Z", "command": "apply", "appPrivacy": "1.7.0",
    "unit": "ID7", "mainappVersion": "8.2.10-pr-…", "patchSet": "8.3.2", "fingerprint": "2e27c95456f542e6",
    "state": "patched",
    "files": [ { "kind": "main", "path": "/usr/lib/oap-mainapp/src/main.js", "sha256": "…", "stockSha256": "…" } ],
    "edits": [ { "id": "update-availability-sweep", "title": "update-availability sweep", "file": "main",
      "required": false, "result": "skipped-not-found", "found": 0, "expected": 1,
      "anchor": "this.appRegistry.getAll(),app=>{const appId" } ] } ],
  "history": [ { "time": "…", "command": "apply", "appPrivacy": "1.7.0", "unit": "ID7",
    "mainappVersion": "…", "fingerprint": "…", "state": "patched", "skipped": ["update-availability-sweep"],
    "refused": [] } ] }
```

- `latest`: the last run per MainApp fingerprint, for the last 8
  fingerprints, newest last. `result` is `applied`, `not-applied` (it fits;
  the bundles do not carry it), `skipped-not-found`, `refused-not-found`,
  `refused-ambiguous` or `not-applicable` (a predicate copy no applied edit
  calls); `found` and `expected` count the anchor in the stock bundle.
- `history`: the last 20 runs whose outcome differs from the one before.
- It names versions, paths, sha256s and short excerpts of MainApp's own
  code, nothing of the car or its owner. It survives MainApp updates, so it
  shows which edits did not fit which firmware.

`check --json` carries it as `record`, and the deploy tool's
`status --json` as `app_privacy_record`.

## Verify

```sh
# in this repository
sh native/app-privacy/test/run.sh        # Node 8.16.2 in Docker
node native/app-privacy/test/test_patch_mainapp.js
node native/app-privacy/patch_mainapp.js check-apps apps
```

Set `FIRMWARE_MAINAPP_DIR` to a decoded oap-mainapp folder to also test
against its bundles; `run.sh` passes it into the container.
`FIRMWARE_MAINAPP21_DIR` does the same with a decoded MainApp-21 (9.3.4 or 9.2.15),
`FIRMWARE_MAINAPP_8_1_1_DIR`, `FIRMWARE_MAINAPP_8_2_10_DIR`, `FIRMWARE_MAINAPP_8_2_0_DIR`,
`FIRMWARE_MAINAPP_6_5_5_DIR` and `FIRMWARE_MAINAPP_6_4_8_DIR` with a decoded oap-mainapp 8.1.1, 8.2.10,
8.2.0, 6.5.5 or 6.4.8.
