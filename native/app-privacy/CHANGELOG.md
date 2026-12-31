# app-privacy changelog

## Unreleased

## 1.8.5

- Requires deploy tool 0.8.52 or newer, which keeps the apps on the head unit's Apps page when an App privacy update fails.

## 1.8.4

- Maintenance update for installing and removing privacy settings on older software versions.

## 1.8.3

- Restore the affected files after a partial write or a failed directory sync. Give each settings update its own temporary file.

## 1.8.2

- With a deploy tool that has "Restart pending" for it, an update on iDrive 7 takes effect at the next start of the head unit, with no restart of the apps; `check` reports `nextStart` until then.
- The deploy tool checks the patch at the start an update takes effect, and goes back to the version before when it is not in place.
- When one of MainApp's two bundles cannot be written, the other one is put back.

## 1.8.1

- On iDrive 7 MainApp 8.3.2, 8.2.10 and 8.2.0, a BMW app update interrupted while its registration is missing can resume under its original UID with its data intact. If the home cannot be reused, MainApp can install in a free slot with default settings and leave the old data in place. A staging failure leaves an installed app in place. A fresh install over its disk limit releases its UID after cleanup.

## 1.8.0

- Fixes three faults of MainApp that leave apps' uids taken for good, for every app: a power cut while MainApp writes an app's registry entry leaves the old entry or the new one, so MainApp keeps the app under its uid instead of installing it again under a new one (MainApp 8.3.2, 8.2.10, 8.2.0, 8.1.1 and MainApp-21 9.3.4, and 6.5.5 where its code matches 8.1.1's; on a full disk it writes the entry as it always did); an uninstall whose app made a folder only the app may enter removes the app's home and frees its uid; and a failed install of a new app frees its uid once its home is removed (both also on 6.4.8). Each runs MainApp's own code instead on any error.

## 1.7.7

- Uses less CPU and memory in the running app manager and when applying or reverting patches, stays resilient to module load order, and writes records and boot stamps durably across sudden power loss.

## 1.7.6

- Reduces repeated disk reads in the running app manager and speeds up startup verification and patching. Writes patched files more safely so an interrupted write cannot leave an empty file.

## 1.7.5

- A start with MainApp's bundles and app-privacy as they were at the last start runs no Node: the boot unit compares checksums only.

## 1.7.4

- At each start, while MainApp's bundles are exactly as app-privacy last patched them, it only checks their checksums and leaves them and its record untouched. Checking and patching the bundles takes less memory and less time.

## 1.7.3

- iDrive 7: MainApp 8.2.0 is patched too, with the same effect as on the other iDrive 7 releases: our apps are left out of its backend app inventory and updates, app-repository queries and downloads, corrupt-app reports and diagnostic readout, and a crashed one is only restarted.

## 1.7.2

- iDrive 7: MainApp 6.4.8 is patched too, with the same effect as on 8.1.1. Its second backend app-management service also leaves our apps out of its app inventory and its update of every app. Like 6.5.5 it ships `main.bundle.js` and `AppManagement.bundle.js` beside bytecode-loader stubs, which the tool patches.

## 1.7.1

- iDrive 7: MainApp 6.5.5 is patched too, with the same effect as on 8.1.1: our apps are left out of its backend app inventory, backend-triggered and autonomous updates, app-repository queries and downloads and corrupt-app reports, and a crashed one is only restarted. On 6.5.5 `main.js` and `AppManagement.js` are bytecode-loader stubs, so the tool patches `main.bundle.js` and `AppManagement.bundle.js` beside them.

## 1.7.0

- Edits are required or optional. Required: the crash recovery and its restart count, the package source (our apps are installed only from their own package) and, on iDrive 7, the keychain time limit. Optional: every edit that only keeps our apps out of a backend report or query. A MainApp whose bundles lack an optional edit's anchor is patched without that edit; one that lacks a required edit's anchor, or has any anchor more often than expected, is still refused with nothing written.
- A MainApp release the tool does not know takes the edits of the known release that fit it with the fewest left out (the newest on a tie), under the same rules.
- Each `apply`, `check`, `boot` and `revert` records what it made of every edit in `/var/opt/app-privacy/edit-record.json`: per MainApp fingerprint, with the MainApp version, the bundles' paths and sha256s, and a short history. `--json` results name each edit's result (`edits`) and the optional edits left out (`skipped`); `check --json` includes the record.

## 1.6.2

- iDrive 7: MainApp 8.2.10 is patched too, with the same effect as on 8.3.2: our apps are left out of its backend app inventory and updates, app-repository queries and downloads, platform analytics, corrupt-app reports and DiagOap readout, and a crashed one is only restarted. The tool's JSON names it `8.2.10` in `mainapp`. MainApp 8.3.2 and 8.1.1 are patched exactly as before.

## 1.6.1

- iDrive 8: MainApp-21 9.2.15 is patched too, with the same effect as on 9.3.4: our apps are left out of its backend app inventory and updates, app-repository queries and downloads, release notes requests, platform analytics, corrupt-app reports and DiagOap readout, and a crashed one is only restarted. The tool's JSON names it `9.2.15` in `mainapp`. MainApp-21 9.3.4 is patched exactly as before.

## 1.6.0

- iDrive 7: MainApp 8.1.1 is patched too, with the same effect as on 8.3.2: our apps are left out of its backend app inventory, backend-triggered and autonomous updates, app-repository queries and downloads and corrupt-app reports, and a crashed one is only restarted. 8.1.1 has no platform analytics or DiagOap readout to filter. The tool's JSON names the MainApp release in `mainapp`. MainApp 8.3.2 is patched exactly as before.
- Requires the deploy tool 0.6.3, which installs apps on MainApp 8.1.1.

## 1.5.0

- iDrive 7: MainApp gives a local-only app's keychain creation (`CertificateManager.js`) 125 s instead of 35 s, so the deploy tool's longer wait and its diagnosis can finish. Stock apps are unchanged. iDrive 8 is unchanged.

## 1.4.0

- iDrive 8: MainApp-21 (`/usr/lib/oap-mainapp21`) is patched too, at the next start of the head unit. Our apps are left out of its backend app inventory, app-repository queries and downloads, release-notes request, install/crash/start/stop analytics, corrupt-app reports and DiagOap readout. A crashed local-only app is only restarted, with the same 5 restarts in 10 minutes as on iDrive 7; one left stopped can be started again from its tile. On iDrive 8 the tool never asks for MainApp-21 to be restarted (`nextStart` in its JSON instead). iDrive 7 is unchanged.

## 1.3.0

- A local-only app that crashes is only restarted: its data is kept, it stays installed and its tile stays enabled. After 5 restarts in 10 minutes, the next crash leaves it stopped until it is started again (its tile, MainApp, or the next boot); deaths while the head unit shuts down do not count. Other apps keep MainApp's crash recovery.
