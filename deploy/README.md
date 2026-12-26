# deploy: our tools and apps on the head unit

One installer puts our root tools (`native/<id>/component.json`) and OAP apps
(`apps/<id>/release.json`) on the unit, updates, rolls back and removes them,
snapshots every change first, and restores a snapshot on request.

| Part | Runs on | What it does |
|---|---|---|
| `deploy/mgu-install.js` | the owner's computer (Node 18+; Windows, macOS, Linux) | the first install over SSH from the published release, the updater's tokens, USB sticks as local repos |
| `deploy/install.sh`, `deploy/install.ps1`, `deploy/installer/` | the owner's computer, without Node | run `mgu-install.js` as a standalone executable from the `installer` release |
| `deploy/hu` | the Mac (system Node) | packs tool artifacts, installs components built from this checkout over SSH (development) |
| `deploy/sources.json` | | the updater's sources the installers seed: the Store's own, idrive7-apps, idrive-apps, car-apps and idrive7-system-monitor |
| `deploy/transport/` | the Mac (system `python3`) | finds the unit's sshd over ENET or the hotspot, relays ENET, and the `--arm-debug` bootstrap |
| `deploy/unit/mgu-deploy.sh` → `mgu-deploy.js` | the unit, as root, under its Node 8 | the installer itself |
| `tools/oap_link.js`, `tools/oap_pack.js` | the unit (and the build machine) | build source packages and prepare packages built elsewhere |
| `deploy/component.json` | | the installer as a tool component, `mgu-deploy` |

The updater (`native/mgu-updater`) installs everything it downloads through
the installed deploy tool, `/var/opt/mgu-deploy/mgu-deploy.sh install
--artifact <file> --yes`, so every install takes the same path, whichever
installer starts it.

## mgu-install

`deploy/mgu-install.js` is the owner's side: one file, no dependencies,
Node 18 or newer, driving the system's OpenSSH client (built into
Windows 10/11, macOS and Linux). It runs from a file or from stdin
(`curl -fsSL <raw URL> | node - first-install ...`).

```sh
node mgu-install.js first-install [--from <folder>] [--no-renderer] [--no-uplink] [--token] [--no-restart-prompt] [ssh options]
node mgu-install.js token [--list [--json] | --remove <id>] [ssh options]
node mgu-install.js uninstall [--yes] [--from <folder>] [--no-restart-prompt] [ssh options]
node mgu-install.js status [ssh options]
node mgu-install.js usb-repo <stick folder> [<input>...]
```

```powershell
node .\mgu-install.js first-install --identity $HOME\.ssh\mgu_root_key --token
node .\mgu-install.js token --host 192.168.1.50 --identity $HOME\.ssh\mgu_root_key --list
node .\mgu-install.js usb-repo E:\ github:robertnisipeanu/mgu-store
```

Exit status: 0 done, 1 failed, 2 refused or bad usage; `token` and
`status` return the deploy tool's own exit status.

**Finding the head unit.** `first-install`, `uninstall`, `status` and
`token` find the head unit by themselves and print which connection they
used: the car's hotspot (`172.16.222.97:22`) when it serves SSH, else ENET
on each interface with a `169.254.x.x` address (the address the vehicle
gateway reports for the head unit, read without changing any session, or
the last ENET address that answered). When the head unit is found but its
SSH does not answer, it stops with `found the head unit at <address>, but
its SSH is closed: enable root SSH first, then run this again`. When
nothing answers it stops, naming the hotspot, the ENET cable and
`--host`; on Linux it also says how to give the ENET adapter a link-local
address (`nmcli con mod <its connection> ipv4.method link-local`), or,
with several link-local interfaces, to unplug the others or give `--host`.

**SSH options:**

| Option | What it does |
|---|---|
| `--identity <key file>` | root's private SSH key, instead of being asked for it |
| `--host <address>`, `--port <n>` | reach the head unit there and skip the search (port 22; `--host` defaults to the hotspot's address) |
| `--user <name>` | SSH user (default `root`) |
| `--ssh-opt <option>` | an extra `ssh -o` option, e.g. `ConnectTimeout=30`; repeatable. Through a jump host give `--host` too: `--host <head unit> --ssh-opt ProxyJump=<jump host>` |

The unit's host key is neither asked about nor kept: every car's hotspot
has the same address, and a unit's key can change.

**Root's key.** At a terminal, when the head unit refuses the keys ssh
offers by itself, or `--identity` names no file, it asks for the SSH root
tool ([idrive7-8-ssh-root](https://github.com/cauliflowermossgrape/idrive7-8-ssh-root))
or root's key: Windows' file dialog, elsewhere a path dragged onto the
terminal. A private key is used as it is; for a folder, or a file in one,
it takes the key the tool saved for each car,
`data/enrollments/<VIN>/id_rsa`, from that folder, the folders in it or
the four above it, and signs in with the first the head unit accepts,
printing its path for `--identity` next time. Nothing selected stops the
run. Without a terminal, ssh's own failure stands.

While a step takes longer than 30 s it prints a line about every 30 s.
Stopped with Ctrl+C, it prints `stopped; run the same command again to
finish`.

**The run's log.** Every run writes what it prints, and how each step on the
head unit ended, to a log of its own on the computer, named on its first
line (`Log: <file>`): `%LOCALAPPDATA%\mgu-store\logs` on Windows,
`~/.cache/mgu-store/logs` on macOS and Linux, the newest 20 kept. A run
that fails ends with `Send this log when you report the problem: <file>`.

**A head unit that stops answering.** A connection that gets no answer for
about a minute ends. When that happens during `first-install`'s install,
it waits up to 3 minutes for the head unit to answer again and says which
it was: the head unit restarted, the install continues on the head unit by
itself (running the same command again waits for it first), the install
may not have finished, or the head unit still does not answer. Exit status 1 each
time; running the same command again finishes the setup. Once the install
has started on the head unit, it finishes by itself when the connection
goes away.

**An install already running.** When an earlier install (another
`first-install`, or the Store's updater) is still running on the head
unit, `first-install` waits for it before sending anything, saying so, for
up to an hour, as long as the deploy tool itself waits.

**Downloads** that fail for the network's or GitHub's sake, or get no data
for 30 s, are tried again, three times in all.

**Without Node.** The `installer` release of `robertnisipeanu/mgu-store`
holds `mgu-install.js` built into standalone executables
(`mgu-install-<os>-<cpu>.gz` for `windows-x64.exe`, `windows-arm64.exe`,
`macos-arm64`, `macos-x64`, `linux-x64` and `linux-arm64`, and their
`SHA256SUMS`). `deploy/install.sh` (POSIX sh) and `deploy/install.ps1`
(Windows PowerShell 5.1 and PowerShell 7) download the one for the
computer, refuse it when its sha256 differs, run it with their own
arguments and return its exit status; `MGU_INSTALL_DOWNLOAD` names another
folder of the same files.

```sh
curl -fsSL https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.sh | sh -s -- usb-repo /Volumes/STICK
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.ps1))) token --list
```

### first-install

Before installing, the car is parked, on stable power (engine running or a
charger connected), and stays awake until the command finishes.

The installer accepts one first install at a time. Its waiting message
reports the same running command. Before unpacking, it checks that
`/var/opt` is mounted writable and has room for the kit, the expanded
packages and working space. It removes its kit on exit. After a power
cut the next first install also removes marked kits from earlier boots.

It installs the newest `catalog` release of `robertnisipeanu/mgu-store`
(release/README.md): the deploy tool, app-privacy, the updater, Python, the
Store, the renderer `mgu-render` and the internet uplink `mgu-uplink`
(`--no-renderer` and `--no-uplink` leave those two out). Each file is
checked against the catalog's size and sha256 before anything is sent; the
Store is built on the unit. Newer installed tools and apps are kept, so
running it again is safe. It seeds the updater's default sources
(mgu-store, idrive7-apps, idrive-apps, car-apps and idrive7-system-monitor;
kept when the unit has its own). With `--token` a GitHub token is added
afterwards (`token`, below).

It ends with `Setup is done`, or `Restart the head unit to finish setup.`
and, at a terminal, `Restart the head unit now? [y/N]`; `y` restarts the
head unit the way the Store's **Restart head unit** does. The question is
not asked under CI or with `--no-restart-prompt`. When the Store's
tile cannot show, it says `The Store's tile cannot show:` and why.

It stops before any download (exit 2) when the head unit's coding is
missing or holds the default values while no app manager runs: the head
unit then never starts its app manager, so the Store cannot install.
Restore the head unit's coding from a backup (BimmerCode, E-Sys or ISTA)
or have HU_MGU coded to the car, restart the head unit and run the install
again.

**first-install --from <folder>** installs from a folder `usb-repo` wrote
(`<folder>/mgu-repo/mgu-store`) instead of GitHub, each file checked the
same way. For a computer that has internet only away from the car:

```sh
node mgu-install.js usb-repo <folder>                                                   # at home
node mgu-install.js first-install --from <folder>/mgu-repo/mgu-store --identity <key>   # at the car
```

### uninstall

Removes everything the Store setup put on the head unit: the apps and tools
the deploy tool installed (from any source), the app manager patch, the
provisioning fallback, the updater's sources and tokens, and last the
deploy tool with its backups. It lists them first and asks `Remove all of
it? [y/N]`; `--yes` answers for you, and without a terminal it removes
nothing unless given `--yes` (exit 2). It ends with one line:

- `Removed: nothing of the Store setup is left on the head unit.`
- `Removed. Restart the head unit to finish.` (on iDrive 8, `Restart the
  head unit to finish: <apps> and the deploy tool go at its next start.`),
  then the restart question;
- `Not finished: <what> is still on the head unit. Run uninstall again to
  finish.` (exit 1), or, when what is left goes only after a restart,
  `… Restart the head unit, then run uninstall again to finish.`

```sh
curl -fsSL https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.sh | sh -s -- uninstall
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.ps1))) uninstall
```

### status

Shows the available space on `/var/opt` even without a deploy tool.
The deploy tool's report includes each tool and app,
each app's tile (`tile=provisioned`, `fallback` or `hidden`) and what waits
for a restart. It changes nothing on the unit. Paste the output when asking
for help:

```sh
curl -fsSL https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.sh | sh -s -- status
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/robertnisipeanu/mgu-store/main/deploy/install.ps1))) status
```

### token

Adds a GitHub token for the updater, read from a hidden prompt (or from
stdin when stdin is not a terminal and the script came from a file); never
from an argument or the environment, never printed. `--list [--json]`
names the stored tokens (id, label, account; never a token) and `--remove
<id>` removes one. The running updater uses a new token at once.

**Downloads** from a private repository take a token: the one given with
`--token`, else the GitHub CLI's (`gh auth token`), else one typed at a
hidden prompt.

### usb-repo

Writes a local repository onto a stick for a car without internet. Each
input becomes `mgu-repo/<name>/`, which the updater reads as a source while
the stick is in (native/mgu-updater/README.md, "USB media"):

| Input | Folder | Written |
|---|---|---|
| `github:<owner>/<repo>` with a `catalog` release | `<repo>` | its catalog.json and every artifact, each checked against the catalog's size and sha256 |
| `github:<owner>/<repo>` with release assets `<id>@<x.y.z>.tgz` / `.mgu` | `<repo>` | a catalog of the newest of each id, each asset checked against its size |
| `https://.../catalog.json` | `<host>-<folder>` | as a catalog release |
| a folder with `catalog.json` (a `dir:` publish) | its name | as a catalog release |
| a folder with `mgu-repo.json` (a checkout) | its name | the repository's files, which the unit builds |
| package files `*.tgz`, `*.mgu` | `local` | apps, source packages, tool kits and renderer packages; of an id the higher version stays |

No input: `github:robertnisipeanu/mgu-store`. The stick's copy of a
`github:` or https source updates what that source installed
(native/mgu-updater/README.md, "Ids"). Catalog icons are copied beside the
catalog; one that cannot be read or does not match is left out. A folder is
replaced only once its new copy is complete; the stick's other files stay.
A folder over the updater's limits (catalog.json over 1 MiB, a checkout over
200 MB or 20000 files) or an artifact that does not match is refused.

## deploy/hu (development)

Installs components built from this checkout over SSH.

```sh
deploy/hu check  [<id>...] [--artifact <file>...]   # read-only checks of the unit (and the artifacts)
deploy/hu install [<id>...] [--with-uplink] [--artifact <file>...] [--updater-token-file <file>]
                                                    # build and install; no ids: every component but mgu-uplink
deploy/hu status [--json]
deploy/hu uninstall <id> --yes
deploy/hu rollback <id> --yes                       # a tool back to its other kept version
deploy/hu backups
deploy/hu restore [name] --yes                      # default: stock
deploy/hu fallback on|off|status|migrate
deploy/hu updater-token [--updater-token-file <file>] | --list [--json] | --remove <id>
deploy/hu artifact <dir> --out <dir>                # one tool artifact: native/<id>, or deploy
deploy/hu connect [--hold <seconds>] [--cmd <command>]   # reach root on the unit (below)
deploy/hu help
```

Bare ids name components to build locally (`app-privacy`,
`robertn_store`, ...); `--artifact` names files already built. After a
successful `install`, the updater's sources are seeded from
`deploy/sources.json` (kept when the unit has its own), and a token file
(`--updater-token-file`, or `HU_UPDATER_TOKEN_FILE`) is stored as the
updater's token. A token file is never committed; its content travels on
ssh's stdin only. `--keep-stage` keeps the upload folder on the unit.

SSH options: `--user` (`HU_USER`, root), `--identity <key>` (`HU_IDENTITY`),
and repeatable `--ssh-opt <option>` passed as `ssh -o`.

Exit status: 0 done, 1 failed (rolled back where it applies), 2 refused
before anything changed (and bad usage), 3 stopped by the MainApp guard
(iDrive 7): what it changed stays and is taken up at the next start of the
head unit.

### Connecting

`--host <addr>` (`HU_HOST`) and `--port <n>` (`HU_PORT`, 22) name the target
themselves: ssh goes there as given (host `172.16.222.97` when only a port
is given), and host-key checking is left to `--ssh-opt`.

Without them, every SSH command (and `connect`) finds the unit with
`deploy/transport/mgu_connect.py`:

- **ENET** when a `169.254.x` adapter is present (or `--iface <if>`): the
  unit's address is `--hu-ip <addr>`, else the one the gateway reports,
  else the last one that answered. A relay `127.0.0.1:<lport>` (`--lport`,
  2222) carries ssh.
- **The DIRECT-BMW hotspot** (`--wifi`, or no ENET adapter): ssh goes
  straight to `172.16.222.97` (or `--hu-ip`).

The unit must already have permanent root SSH. When no candidate serves
SSH, the command stops: "Permanent (field-mode) SSH seems disabled on this
HU".

**`--arm-debug`** is for a first-time bootstrap only, over ENET, when
permanent SSH is not set up yet or a firmware update removed it. **Arming
invalidates the MyBMW login and personal settings.** It arms debug mode,
relays to the debug sshd and disarms when the command ends, unless
`--keep-armed`. When no SSH appears after arming, debug is left armed and
the command says to restart the unit (or hold the volume/power knob about
25 s) and run it again with `--arm-debug`. Then set up permanent SSH on the
unit and go back to the default. It needs the Python package
`cryptography`, and cannot be combined with `--wifi` or `--hu-ip`.

**Assets.** The SSH key and the debug-certificate material are **not in this
repository** and must never be committed. `--assets-dir <dir>`
(`HU_ASSETS_DIR`; default `~/.config/mgu-store/assets`) holds
`mgu_ssh_key_rsa.pem` (root's key on the unit), and for `--arm-debug` also
`asset_03.bin` (PMO intermediate CA certificate) and `asset_04.bin` (its
key). `--identity` replaces the key.

```sh
deploy/hu connect                       # ENET or hotspot; prints the ssh command, holds until Ctrl-C
deploy/hu connect --hold 1800           # hold the relay 30 min for ssh from another terminal
deploy/hu connect --wifi --cmd 'id'     # one command
deploy/hu status --hu-ip 169.254.125.24
deploy/hu connect --arm-debug --keep-armed --hold 1800   # bootstrap only, see above
```

## On the unit

```
mgu-deploy.sh check [--artifact <file>...]
mgu-deploy.sh install [--artifact <file>...] [--skip-older] [--other-source] [--leave <id>...] [--keep-safe-mode] [--repair] [--yes]
mgu-deploy.sh install --older --artifact <file> [--keep-safe-mode] [--yes]   # an app older than the installed one
mgu-deploy.sh install-batch --artifact <file>... [--needs <id>=<id>]... [--cancellable] [--keep-safe-mode] --yes
mgu-deploy.sh status [--read-only] [--json [--no-journal]]   # --read-only: changes nothing
mgu-deploy.sh relay [<id>...] [--keep-safe-mode] --yes   # a stale tool's files again, without its install step
mgu-deploy.sh setup <id> --yes                # a tool laid again, its install step included
mgu-deploy.sh uninstall <id> [--yes]          # refused while an installed component requires it
mgu-deploy.sh remove-all [--json] | remove-all --yes
mgu-deploy.sh rollback <id> [--keep-safe-mode] [--yes]
mgu-deploy.sh restore [name] [--yes]
mgu-deploy.sh backups
mgu-deploy.sh fallback <on|off|status|relist|migrate> [--yes]
mgu-deploy.sh updater-token                   # a token on stdin
mgu-deploy.sh updater-token --list [--json] | --remove <id>
mgu-deploy.sh updater-sources                 # sources.json on stdin
mgu-deploy.sh sdk-donor [--json]
mgu-deploy.sh safe-mode [--json] | safe-mode off --yes
mgu-deploy.sh appmanager [--json] | appmanager adopt [--yes]
mgu-deploy.sh apply-pending                   # iDrive 8, at boot
mgu-deploy.sh relist                          # iDrive 8, at boot
mgu-deploy.sh recover-update                  # iDrive 7, at boot
mgu-deploy.sh verify                          # at boot
mgu-deploy.sh remove-unused                   # at boot
```

`install` without `--artifact` takes every `*.tgz` and `*.mgu` in
`./artifacts` beside the script. Tools install before apps, `app-privacy`
first. `--other-source` (the updater's) installs a tool another source
installed, deactivating the version it replaces first. An app older than
the installed version is refused, but with `--older` (the updater's, when
the app's source wants that version: native/mgu-updater/README.md,
"Versions"), which installs it as `rollback` goes back: uninstalled, then
installed from the artifact with its data carried over. Each artifact is its own transaction: when one fails, only its
changes are undone, and the ones installed before it stay. One changing
command runs at a time; another waits for it, up to an hour.

### Several components in one run

`install-batch` (the updater's) installs several artifacts in one run and
gives each an outcome of its own: one that is refused or fails is put back
alone, and the rest goes on. Tools go before apps, in the order given, so
the caller names what others need before them. A deploy tool that has the
command lists `install-batch` under `can` in `status --json`.

- **Shared:** the start, the lock and the checks of the head unit; for
  consecutive tools the window in which `/` is writable, the
  `daemon-reload` and the 10 s in which every restarted service is watched.
  app-privacy, a tool that needs another of them, the version that is
  installed already, a tool an earlier run left cut short, and tools that
  share a file have a window of their own. When a shared window fails, each of its tools
  goes back and is installed again on its own.
- **Each one's own:** its snapshot, hooks, `check`, records and rollback. A
  rollback puts back the tool's own files and takes out only its own names
  from the lists the tools share.
- **Apps** go to the app manager one at a time, but for updates on iDrive 7,
  which run several at once (below).
- `--needs a=b`: `a` is begun only once `b` of the same run is installed.
- `--cancellable`: each artifact has an empty file `<artifact>.queued`
  beside it, which the run takes away as it begins that artifact. The caller
  cancels one by taking the file away first.

The run prints a line for each step, `@batch ` and a JSON object naming the
artifact by its path:

| Line | Meaning |
|---|---|
| `{"at": <file>, "phase": "install"\|"check"}` | it is under way |
| `{"done": <file>}` | it is installed, on disk with its records |
| `{"failed": <file>, "why": <reason>, "refused": <bool>}` | it is as before (a first install whose service is not healthy stays, as in `install`); `refused`: nothing of it was changed |
| `{"cancelled": <file>}` | not begun: its `.queued` file was gone |
| `{"later": <file>}` | not begun: what it needs failed, it found no room in RAM beside the others, or it is an app and the app manager did not finish one before it in time or stopped meanwhile; for another run |

It exits 1 when one failed. An artifact without an outcome when the run
ends was not finished: the run was stopped, or failed before it began any.

A run cut short (killed, or a power cut) leaves each component done or put
back. An app is put back at the next start as after any update cut short.
An app put back also gets its permissions again, which the app manager takes
away at the beginning of an update: with BMW's own `aclManager.js`, in the run
that puts it back, once nothing of the cut update sets them any more, or,
after a power cut, 150 s into the start, in safe mode too. When that fails it is tried again at the next start, five times in all;
`status` names the app until then (`permissions_due`).
A tool is marked in `state.json` while it changes and while it goes back;
the next install or removal puts it back, and so does the check at the next
start (`mgu-deploy-verify.service`). That can itself be cut or fail at any
point and is then done again, five times in all. Until it is through
`status` says its install was cut short, and the updater has it repaired;
after the fifth `status` says why it could not be put back, and the updater
installs the tool from its source, once.

### Room and packages

Install and update checks leave 512 MiB and 2,048 free inodes on
`/var/opt` for other services. They use space available to ordinary
users and account for unpacking, temporary copies and backups. The
root filesystem has a separate 5 MiB and 64 inode margin. MainApp uses
the app archive in its `preinstalled_apps` directory under `/usr/lib`.
The incoming archive is staged there before the old one is removed,
even though the app runs from `/var/opt/public/oap`. These checks
are estimates. Other processes can still consume storage during a run.

Before checking space for an app install, the deploy tool can unlink its
abandoned package copies in `preinstalled_apps`. The file needs the
`.tgz.mgu-deploy.tmp-<pid>` suffix or an exact app, version and PID match
in the interrupted install record for `.tgz.tmp-<pid>`. The writer must
be gone. The check skips linked files, mounted paths, uncertain root
mount state and files another user can write.

The package path matters on both generations. MainApp uses it as the
preinstalled source and MainApp-21 also uses its filenames for the
installable list. The private rollback store under `/var/opt/mgu-deploy/kept`
is accessible only to root. A link to it would leave MainApp without read
access, and a snapshot of a symlink would save only the target name.
Relocation needs a readable package store with a lifetime independent
of rollback pruning, available before MainApp starts, and verified restore
after an interrupted install on both generations.

The safe mode service sets aside 64 MiB after five minutes of uptime
when at least 1,088 MiB and more than 4,096 inodes are available.
At a start with less than 128 MiB or fewer than 256 free inodes it
releases this file before recording the start. This can give the unit
room to start if the service still runs. It cannot restore overwritten
data or clear an exhausted app quota.

`status --json --no-journal` leaves out the last lines of each unit's
journal, which take most of its time.

`status --json` reports `storage.available` in bytes and `storage.inodes`
for `/var/opt`, or `null` for `storage` if it cannot be measured, and
`storage_system` the same for the root filesystem.

`status --json` also gives `inputs`: each file the run read, with its stamp
as it read it (`size:mtime:ctime:inode` as `lstat` gives them, times in
ms; for a link `>` and its target's, `>-` when it leads nowhere; `-` when
absent), a file the run wrote or a folder whose entries it changed as the
run left it; `/proc/mounts` as the first 16 hex digits of the sha256 of
its text, nothing else of `/proc`, `/sys` or `/dev`. While every stamp
holds, and the head unit and its app manager process are the same, the
answer holds too, up to `inputs_until` (epoch ms) when it gives one; the
units' states and journals, `running`, `storage`, `storage_system` and `app_uids` are live and not
covered. A run gives no `inputs` when its answer rests on more: a repair
it made, left pending or that failed, another run holding the lock, an HMI
it could not read, the head unit told by its running HMI, or a file it read
that changed from the second before the run on. The updater keeps the
answer by them.

`--repair` (the updater's) installs again an app `status` lists under
`lost_apps`, from its kept package, once: after that, or when it fails,
the app is listed under `lost_held` with the reason until it is installed
from the Store. The Store, which only it could install, is held until the
next start of the head unit instead, so the repair tries it once at each
start. A repair needs less free space than an install: it leaves 16 MiB
and 128 inodes on `/var/opt`, 1 MiB and 16 inodes on the root filesystem.
A capacity check that stops it before the app
manager takes it leaves the app eligible for another start, and `status`
gives the reason (the app's `short` under `lost_apps`). While safe mode
is on, every lost app but the Store
(which has **Leave safe mode**) is held; the Store too under an updater before
0.8.47.

On iDrive 7, `status --json`'s `fallback.lost` says that the provisioning
fallback, which gives our apps their tiles, is off while apps of ours are
installed. `fallback relist` (the updater's, once per start) turns it on again
and restarts the app manager once, under the rules of "Bouncing the app
manager"; an install with no app to install does the same.

On iDrive 7, an app's first install frees app uids when the app manager has
none left: the old homes of Store apps, as `status` judges them (below),
go, with their copies in the driver profiles' folders, their data archived
first; not those changed in the last 10 minutes or that a process runs
from. `status` shows the free app uids and those held by no app.

In `status --json`, `app_uids` includes the UTC sample time (`sampled_at`)
and all app IDs claiming each uid (`registered`). An empty registry, an
unreadable entry, a missing or invalid uid or two claims on one uid make
`registry_valid` false. The counts then describe only the readable claims.
A held uid with `temporary: true` has only an unfinished install's package
in `source_tmp`. A package name alone cannot establish that a home is
safe to remove. `status --read-only` skips all upkeep.

The app manager's update of an app deletes its registry entry and folders
and writes them again. When the head unit goes off in between, the app
manager finds no entry at its next start and installs the app again under
a new uid, leaving the app's data in the old home and its uid held. On
iDrive 7 an app update keeps a copy of those folders while it runs and
marks the old home as one whose data follows the app. Tool maintenance
keeps the copy and the snapshot while that app update is pending. Recovery
restores only that app's listing, preserving changes to other listings.
At the next start,
before the app manager, the provisioning fallback's unit runs
`recover-update`: an update cut short whose app has no readable registry
entry is put back as it was before (the folders, the app's packages, the
app list, then the entry, written whole), so the app keeps its uid and
data, and its update can be installed again. When the app runs under a new
uid anyway, its data, kvs and share folders and its copies in the driver
profiles' folders move to its new home at the next start, or at a `status`
while it does not run; what the new install had there is kept beside, and
goes when the app is removed. Data that cannot be moved keeps its home, and
nothing moves from a uid the app manager has given to another app.

`status` (as root) removes the old home of a Store app the app manager
registered under another uid, with its copies in the driver profiles'
folders, which frees its uid; also a home holding only an install the app
manager never finished of such an app. A Store app is one beyond doubt:
the old home's source and the app's install both carry the
`"mguLocalOnly"` mark this tool puts in every app package it installs and
name the app, this tool's record has the app, and BMW's provisioning,
read in full, does not name it (one that cannot be read counts as naming
it). The homes of every other app, BMW's own included, are left exactly as
they are. The home's data (its data, kvs and share folders and
the profile copies) is archived first, as root, in
`/var/opt/public/mgu-deploy-home-backups/` in the same encrypted storage
(32 MB in all, the newest kept); a home whose data is larger or cannot be
archived stays. Not a home whose data waits to move or was kept, one
changed in the last 10 minutes or one a process runs from, and none while
a uid claim is unreadable, the registry or driver profile storage is
unavailable, or the app manager is installing. Duplicate claims block
cleanup and data moves for the apps sharing that uid. A `status` stops
after 20 seconds of this and the next one goes on. A uid can stay held
after its home went, for a folder the driver profiles' encrypted storage
keeps until its cache entry goes; it is free from the next start, and at
once when the app manager has no uid left to give (the kernel's unused
dentries and inodes are then dropped).

On iDrive 7, an uninstall whose uid the app manager has meanwhile given to another app
leaves that app's home and quota alone, and no restore or rollback puts
back a registry entry whose uid another app holds.

- **rollback <id>** switches a tool to its other kept version (an update
  keeps the version before), or an app to its kept older package, carrying
  its data over. On iDrive 8 only while MainApp-21 makes app changes in
  place, and every step in place: MainApp-21 uninstalls the app and
  installs the older package. A step MainApp-21 does not take fails the
  rollback: the app stays as it was, or its version is installed again in
  place; when that cannot happen either, or the run is cut short, the app
  comes back with its data at the next start of the head unit, or, when it
  has to be installed again first, over the next two starts.
- **backups** / **restore [name]**: every change is snapshotted first.
  `stock` is the first snapshot ever taken; the three newest others are kept
  across all components. Snapshots used by a running batch or an interrupted
  update stay available for recovery. The current and previous versions kept
  for rollback have their own retention. Identical packages can share blocks
  between snapshots and the rollback copies.
  A restore puts back the files the snapshot recorded and keeps the deploy
  tool and the updater's sources and tokens. It needs `--yes`, or `YES`
  typed at a terminal. A restore of a snapshot taken under other firmware
  that would write system files is refused: after a firmware update, use
  `mgu-install.js uninstall` to take the Store setup off.
- **remove-all** lists what the Store setup put on the unit; with `--yes`
  it removes all of it, the deploy tool last (`mgu-install.js uninstall`
  runs this).
- **sdk-donor** makes a readable copy of the unit's oap-sdk donor bundle in
  `/run/mgu-deploy/sdk-donor/` and prints its path; the updater hands it to
  a repository's own build (docs/PUBLISHING.md).

## Artifacts

A **tool artifact** `<id>@<version>.tgz` holds `component.json` at its
root, `files/<path>`, `units/<name>` and `dropins/<unit>.d/<name>`.
`deploy/hu artifact` builds it from a folder holding a `component.json`
(`native/<id>`, or `deploy` for the deploy tool itself); `build`, when
present, is a command run in that folder first. The same tree gives the
same bytes; `release/release.js` packs tools with this command.

An **app artifact** is one of:

- an OAP package: a flat tgz (`tools/oap_pack.js`, files at the root), an
  npm-format tgz (files under `package/`), or a `.mgu` (`meta.json`, the
  package as `source/`);
- a **source package**: a tgz with `mgu-app.json` at its root, built on the
  unit ("Source packages"). The Store is published this way.

A **service package** (IterioDev's App Manager format: `package.json` with
`mguService`) installs as a tool when it is a renderer ("Service packages").

### component.json

| Field | What it does |
|---|---|
| `id`, `kind: "tool"`, `version` (x.y.z), `title`, `description` | the tool |
| `build` | a command run in the folder before packing |
| `files[{path, from, mode}]` | files installed under `/var/opt/<id>/versions/<version>/`, `current` pointing at the version in use |
| `units[{name, from, runsInSafeMode}]` | systemd units installed in `/etc/systemd/system` ("Safe mode" for `runsInSafeMode`) |
| `enable` | units to enable, as `<target>.wants` links |
| `restart` | units started or restarted after an install; `[]` starts nothing |
| `recmgr` | extra names for recmgr's restart list (letters, digits and `:._+@-`); every service and socket unit the tool installs is listed there already |
| `dropins[{unit, name, from}]` | a drop-in for a unit the tool does not own, such as `hmi.service`; it takes effect at that unit's next start |
| `keepRunning` | `true`: a running service is never restarted by an update or rollback; the new version runs from its next start (a renderer) |
| `crashNames` | program file names for the crash handler's list (letters, digits and `._+-`), when they differ from the tool's executables' names ("The crash handler's list") |
| `postInstall` | `["<script>", "<arg>", ...]`: run with `sh` from `current/` after every install, for at most 5 minutes; a failure is a warning |
| `check` | `["<script>", "<arg>", ...]`: run from `current/` (node for `.js`, else sh) once a new version runs, for at most 5 minutes; a non-zero exit rolls the tool back |
| `activate`, `deactivate` | "Activate and deactivate" |
| `internet`, `uids` | "Internet for selected components" |
| `mguHmi` | `["ID7"]`, `["ID8"]` or both ("Compatibility") |
| `mguProvides` | the capability it provides ("Capabilities") |
| `versionFiles` | source files that carry the version as `VERSION = 'x.y.z'` |

Every unit a tool starts must be up and not restarting 10 s later, and its
`check` must pass, or the tool goes back to its previous version. A unit
starts or restarts only once recmgr has its entry, which it reads at boot:
a new tool's units start at the next boot, and the tool is reported
pending until then. `oapcontroller` is never stopped or restarted: an
artifact naming it is refused.

### Activate and deactivate

A tool may name a command its installs run, `"activate"`, and one its
removal runs, `"deactivate"`: `["node", <argument>...]` (the Node the deploy
tool runs on) or `[<an executable file of the tool>, <argument>...]`,
non-empty strings without `..`, no shell. Each runs as root in the
version's folder for at most 120 s, its output prefixed `<id> activate:`.
When its last non-empty stdout line is a JSON object, `"reboot"` says why
the change needs a head-unit restart (the tool is then pending with that
reason), `"status"` is a line for the output, and `"removeWhenUnused"` lists
files on `/` to remove once no process runs them.

- `activate` runs on every install of the tool (the same version again too)
  and on a rollback to a version that has one, after its units are in
  place. It must be idempotent. A non-zero exit or the timeout fails the
  install, which rolls back.
- `deactivate` runs before a removal or a rollback changes anything, with
  the tool in place. It must succeed, doing nothing, when what it reverts is
  already stock (after a firmware update, say). A non-zero exit refuses the
  removal (exit 2) and the tool stays.

A command that writes to `/` remounts it read-write itself. Stock files the
car's services run as their own user (`/usr/bin/carplay`, `/usr/bin/aapd`,
`/etc/aapd.conf`) must stay readable (and runnable) by them; the deploy
tool puts their mode back with a warning when a hook leaves them otherwise.

### Compatibility

A component may name the head units it is for, `"mguHmi": ["ID7"]`,
`["ID8"]` or both: an app in its `package.json` (or `mgu-app.json`), a tool
in its `component.json`. An app that does not is taken to be for the HMIs
its rhmiData has a UI for. An install on another head unit is refused
before anything changes (exit 2: `oap-cardash 1.1.4 is for iDrive 8 (its
rhmiData); this head unit is iDrive 7`).

### Source packages

A source package is a tgz with `mgu-app.json` at its root
(`tools/oap_link.js` has the format): the app's staged package tree without
`javascript/app.js`, its modules (the entry first), and the require names
its modules take from the oap-sdk. The unit builds it before anything
changes, linking those names from a stock BMW app on the unit (the
**donor**), and installs the result as any app. The same inputs give the
same bundle on the unit and on the build machine. No donor, a module that
does not compile, or a bad `mgu-app.json` refuses the artifact (exit 2,
nothing changed). `"internet": true` in `mgu-app.json` becomes
`"mguInternet": true` in the built `package.json`.

### Packages built elsewhere

An OAP package from another repository installs as it is published, with
what the head unit's app manager needs to install it added:

- an npm-format tgz or a `.mgu` (`meta.json` must name the same id and
  version as its `source/`) is repacked flat;
- `"mguLocalOnly": true` is added to its `package.json`;
- without `node_modules/` or `npm-shrinkwrap.json`, an empty
  `npm-shrinkwrap.json` is added;
- `permissions.json` gets the ACL tables it lacks (`masterAccessTable`,
  `masterRegistrationTable`), empty;
- its SOME/IP manifest gets `de.bmw.infotainment.certification.Certification`
  (`"*"`), without which the app cannot get its keychain;
- on iDrive 7, the interfaces its SOME/IP manifest names that the head
  unit's firmware does not have (such as iDrive 8's `hmi.entrypoint2`) are
  taken out, and the output names them;
- when its javascript calls `require('oap-sdk')` and it ships no
  `node_modules/oap-sdk`, that module is generated from the unit's donor.
  The approach follows `kit/tools/extract_sdk.js` of
  [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)
  (MIT); `tools/oap_link.js` is its own implementation.

A package that needs the oap-sdk on a unit with no donor is refused (exit 2,
nothing changed).

### App package fields

In an app's `package.json`:

| Field | What it does |
|---|---|
| `mguHmi` | the head units it is for ("Compatibility") |
| `mguInternet` | `true`: the app gets internet through the uplink |
| `mguAppStartType` | `manually` (default), `autostart` or `lum`; an `autostart` app starts with the head unit and is started again when it stops. Any other value is refused |
| `mguLocalOnly` | added by the installer: marks the app as ours, so app-privacy keeps it out of the head unit's reports to BMW |

Only a higher version updates an app; the same version is reported as
already installed, a lower one is refused (use `rollback`).

### Service packages

IterioDev's App Manager installs root services as packages: an npm-format
tgz holding `package.json` `{ name, version, mguService }` and an x86-64
program under its name. A renderer (`mguService` `renderer`, name
`mgu-renderd`) installs as a tool of that name, run by
`mgu-renderd.service` from boot; a tether (`tether`, `ipheth-tether`) is
refused: mgu-uplink drives the iPhone. Any other `mguService`, a version
that is not x.y.z, or a program that is not a 64-bit x86-64 ELF of at most
16 MiB is refused.

### Capabilities

A tool may say which capability it provides, `"mguProvides": "<name>"` in
its `component.json`; a service package provides its kind. Providers of one
capability install side by side: renderers keep to their own sockets, and
mgu-render leaves the community socket to another installed renderer
(native/mgu-render/README.md, "Beside other renderers").

**idrive7-apps' own installer.** A tool of ours takes over the renderer and
controller gate units that idrive7-apps' `mgu-app-install.sh` wrote. The
apps that installer put on the unit are updated and removed by the Store
like any app.

### Internet for selected components

A tool whose `component.json` says `"internet": true` lists its numeric
`uids`, or names in `uids` a file under `/var/opt/<id>/` where it keeps
them, one per line; an app's `package.json` says `"mguInternet": true`.
While `mgu-uplink` is installed, those uids and apps get internet through
it.

### The crash handler's list

The head unit restarts when a process crashes whose executable's file name
is not in the crash handler's list. Every ELF file a tool ships executable
goes into the list by its file name; `crashNames` adds others:

```json
"crashNames": ["mgu-uplink", "mgu-wpa"]
```

A name the car's own programs use (`sh`, `wpa_supplicant`, `dbus-send`)
does not belong there: give the program a name of its own instead. Each
name goes in also as `<name> (deleted)`, the name of a process whose
executable an update replaced while it ran. The list takes effect from
the next boot.

Every service a tool installs runs with `LimitCORE=1`, so a crash of it or
of a program it starts restarts that service, not the head unit, and with
a start limit: a service that has started 20 times within 10 minutes stays
failed until the next boot or the next install of its tool.

### The deploy tool as a tool

`mgu-deploy` is a tool component like the others (`deploy/component.json`;
`VERSION` in `mgu-deploy.js` equals its version). Its artifact is
`deploy/unit/`, the crash wipe guard's library (built by `make
check-target` in `deploy/wipe-guard`, the artifact's build step),
`tools/oap_link.js` and `tools/oap_pack.js`; `deploy/hu`,
`mgu-install.js`, the tests and this README are not part of it. A change to
a file of the artifact adds its line under `## Unreleased` in
`deploy/CHANGELOG.md`; the release sets the version (release/README.md,
"Versions"). The updater updates it like any tool. `uninstall mgu-deploy`
is refused: it goes last in `remove-all`.

## On the head unit

### iDrive 8 apps

When the running app manager (MainApp-21) supports it, app installs,
updates and removals take effect at once. Otherwise they are queued and
applied at the next start of the head unit, and the Store shows them as
pending (`installs at the next start`, `removed at the next start`). An
update MainApp-21 rejects at that start is put back to the version before
at the next one.

After the car's first **Update apps and services** with BMW's backend, the
backend's provisioning lists none of our apps. The provisioning fallback
then gives each app of ours what its lines in the das files give it: its
tile, and an `installable_apps` entry that has MainApp-21 install it from
its package in `preinstalled_apps`, never from the backend. So, as under
the das files, MainApp-21 installs an app of ours again at its start when
it is not registered (after its app manager's supervisor wiped every app,
or its registry entry was lost), and a queued update goes in at the next
start.

MainApp-21's crash handling wipes every app on the third crash in a row
(the crash wipe guard, below, keeps ours through the first such wipe),
so the fallback's in-place changes stop for the rest of the boot when
MainApp-21 dies during one of them or within a minute after one. Until
the next start, app changes are queued, and `status` reports why as
`mainapp_guard`. MainApp-21 restarting for any other reason, the head
unit's sleep included, leaves in-place changes on, and the tiles and
listing stay in any case.

### Crash wipe guard

On iDrive 8, oapcontroller, which supervises MainApp-21, uninstalls every
app and deletes its data when MainApp-21 crashes three times in a row, then
starts MainApp-21 again, which installs only what provisioning lists. The
deploy tool keeps our apps through that wipe: their registry entries, uids,
homes and data, their data in every driver profile, their ACLs and tiles
stay as they were, and nothing is installed again. BMW's apps are wiped and
installed again (stock).

- Only the first wipe of a crash row keeps our apps. oapcontroller wipes
  again at the sixth crash of the same row; that wipe and any later one
  removes everything, so an app of ours that keeps MainApp-21 crashing
  cannot keep it down.
- When a wipe is cut short (a power cut, a shutdown), oapcontroller deletes
  everything at its next start. That keeps our apps only when the wipe cut
  short was one that kept them.
- A factory reset, an uninstall in the Store or in BMW's menus, `uninstall`
  and `remove-all` remove our apps (stock).
- From MainApp-21's own folder the wipe keeps its `data/version.json`
  (without it MainApp-21 would take its next start for one after a
  firmware update and disable every app), our apps' registry entries (an
  entry that does not parse is not kept: that app is installed again), the
  fallback's files and our apps' lines of `security/uids.txt`.

The guard is a library preloaded into oapcontroller only. It interposes the
functions that decide what each delete step removes, so each step skips our
apps and removes the rest; an app whose profile folder entry it drops is
never handed to persod's deletion either. Before it reads or changes a
step's data, it checks that the data looks as expected; when it does not,
that wipe runs stock from there on. A unit of the deploy tool,
`mgu-deploy-wipe-guard.service`, runs before oapcontroller at each start
(its drop-in `zz-mgu-deploy-wipe-guard.conf` pulls it in) and loads the
library only when the head unit has everything it relies on: the functions
it interposes, reached through the dynamic linker, and what it needs from
uidrun's policy. Otherwise, and in safe mode, oapcontroller starts without
it. The library looks up everything it uses by name when it loads and does
nothing when something is missing. A crash of oapcontroller can restart
the head unit, and repeated failed starts turn safe mode on, which keeps
the guard off.

Installs, rollbacks and `status` (as root) of the deploy tool set the guard
up on iDrive 8; it is active from the next start of the head unit.
`remove-all` takes it out. `status --json` reports it as `wipe_guard`, a
`{"state", "reason"}` object: `{"state": "active", "reason": null}`,
`{"state": "off", "reason": "<why>"}` (`not set up`, `safe mode is on`, or
what the check at this start found) or `{"state": "pending", "reason":
"active from the next start of the head unit"}`; `null` on iDrive 7. The library logs to
oapcontroller's journal and to `/var/opt/mgu-deploy/wipe-guard/log`.

### IterioDev's App Manager

The Store replaces IterioDev's App Manager
([IterioDev/mgu-app-store](https://github.com/IterioDev/mgu-app-store)): its
app `oap-appmanager` and its tether are refused from any source.
`appmanager adopt [--yes]` takes over what it installed, nothing
reinstalled: its daemon stops, its queued app changes and its renderer
become ours, and the updater gives each app it installed its origin.
`uninstall oap-appmanager` adopts first, then removes it; the apps and
services it installed stay.

### Safe mode

When three starts of the head unit end within 5 minutes, by a crash or
recovery restart none of our tools asked for or with no orderly shutdown
at all (a power cut, a reset), and no start between them stays up 5
minutes, our tools' units stay off from the next start: **safe mode**. The
guard runs first at each start and our tools' units start after it, so the
start that follows the third failed one already runs without them. A
shutdown in order (switching the car off, the Store's or the HMI's
restart) does not count. On a head unit with `hddmgr`, which remounts
`/var/opt` read-only at each shutdown alongside `var-opt-ro.service`, the
guard can find `/var/opt` read-only before it notes the shutdown; such a
start counts like one without an orderly shutdown, except a restart one of
our tools asked for, which never counts. BMW's units are never touched. Units marked
`"runsInSafeMode": true` in their tool's `component.json` still run; give
it to units that recover the head unit or leave safe mode:

```json
"units": [{ "name": "acme-recovery.service", "from": "systemd/acme-recovery.service", "runsInSafeMode": true }]
```

The next install that goes through as a whole (of any app or tool) leaves
safe mode, as does `safe-mode off --yes` (the Store's **Leave safe mode**).
Our tools start again at the next start of the head unit.

#### Several app updates at once (iDrive 7)

The in-place hook (`deploy/unit/fallback_build.js`, `batchHook`) takes up to
eight updates in one request and makes two at once, or three while its
permissions helper works (below). For all of them it holds one place in the
app manager's own install queue: what BMW or the owner starts meanwhile
waits, then runs. The status file's `batch` (2) says that the running hook
takes updates together; without it (an earlier copy still running
until the next start, or an app manager that lacks something the batch
needs) each app is its own request, as in `install`. By themselves always:
fresh installs, and apps whose SOME/IP manifest names `wodInstances`.

- **Load:** an app begins only while the CPU was at least 15 % idle over the
  last 2 s, the app manager and its installer were not at 25 % of all cores
  for 10 s (at 30 s the head unit restarts them and every app), and their
  private memory is within 75 % of the limit at which it does the same
  (provisioning's `hu_ma_memory_out`). After 30 s of waiting the rest goes one
  at a time.
- **Not enabled:** the app manager refuses the update of an app it has as
  disabled: one its provisioning has not reached yet since its start or since
  the app's last update, or one it did not find listed. The first is waited
  for: up to 30 s together with the others, then by itself for up to 5
  minutes, and else it is `later` (`install` says to try again); never a
  restart. The second is updated by itself, as in `install`.
- **Permissions:** for each update the app manager starts its script
  `aclManager.js` twice, each time a new Node process. Meanwhile one helper
  process, started for the request, runs that same script for all of them, in
  the background CPU group the app manager's installer runs its scripts in. A
  call it fails, or does not answer within 10 s, is made by the app manager's
  own script; after two of those, or where the app manager lacks something
  the helper needs, that script makes them all and two apps go at once.
- **One app fails:** it is put back when all have ended, with one restart of
  the app manager for those it had unregistered.
- **The installer or the app manager stops:** no other app begins; the rest
  is `later`. After the app manager stopped, this run does not restart it
  again, and the hook takes one app at a time until the next start of the
  head unit.
- **A power cut:** `state.json` `inflight` has a record for each app. The next
  start puts back each that was unregistered, and takes out the packages of
  those not begun, before the app manager runs.
- The report names one app at work at a time. The run's output, which the
  updater's log keeps, says for each request how many ran at once, the seconds
  of each app, the highest load, and how many permission calls the helper and
  the app manager's own script made.

A tool that restarts the head unit itself writes the start's boot id
(`/proc/sys/kernel/random/boot_id`) to
`/var/opt/mgu-deploy/restart-requested` first, so that restart does not
count.

### After a firmware update

A firmware update puts the root file system back and keeps `/var/opt`:
the components stay installed, but their units and boot entries are gone.
Running `mgu-install.js first-install` again, or any install from the
Store, sets every component up again. A tool with an install step of its
own (`activate`, `postInstall`) gets its files only and is listed as
`needs setup`; its step runs at its next install or with `setup <id>
--yes` (the Store's **Set up**). The app manager marks every app as needing
an update after a firmware update; an install of such an app, already
current, installs it afresh with its data kept.

### Restart pending: changes to the app manager's files (iDrive 7)

The app manager (MainApp) runs from two files that belong together: the
fallback copy of `main.js`, bound over it, and `AppManagement.js`, both
with app-privacy's edits. They change together, at a start of the head
unit, before MainApp runs (`deploy/unit/fallback_pair.js`, run by
`mgu-app-fallback.service`). An update or rollback of app-privacy, or of
the deploy tool when its copy differs, is built and checked on temporary
copies (refused when that fails), becomes the current version, and is
listed in `pending_reboot`, which the Store shows as "Restart pending".
Until that start neither file is written, the app manager is not
restarted, and apps are installed, updated and removed in place.

- **At the start** both files are built and checked in RAM and then put in
  place. When a step fails, the start keeps the pair before.
- **The first start on a new pair is a trial.** When MainApp dies within
  180 s of its start, the MainApp that follows runs the pair before, in the
  same process, so the supervisor counts one death. The pair that failed is
  not tried again: with the same firmware, installing that version again is
  refused, whatever was installed since. Another version of app-privacy or
  the deploy tool is tried once more.
  Without a pair before (the first start after a firmware update), the
  stock files run for the rest of the start and the next start tries again.
  A trial that four starts in a row do not finish ends the same way.
- **A power cut** at any moment leaves a start that finishes or undoes the
  change before MainApp runs (`/var/opt/mgu-deploy/pair/`).
- `status --json` has it as `fallback.pair`: `{"state", "why", "at"}`,
  `state` being `applied`, `trial` (the first start), `kept` (the pair
  before is in use, `why`) or `retry` (this start could not change the
  files, `why`; the next tries again). `verify` rolls app-privacy back when
  its pair failed.
- The files are known by their checksums, recorded when they were put in
  place, and the app manager's age by the boot id and the uptime: a head
  unit's clock is years behind until it is set during the start.

These still restart the app manager at once: the first app on a stock
unit; an app change it cannot make in place; the provisioning fallback or
an app's registration lost; the removal of app-privacy; an app-privacy
update while the files in place are not the ones recorded, or without the
fallback. A deploy tool from before `fallback_pair.js` is refused as an
update or rollback while the installed app-privacy is not in effect.

### Bouncing the app manager

On iDrive 7, an app install the running app manager cannot make in place
restarts it. The app manager's supervisor wipes every app and its data on
the third app manager crash in a row, so the deploy tool waits until the
manager has been up 60 s, and since the last restart as long, before it
restarts it: an install can pause for up to a minute, saying why. When the
manager dies right after a restart anyway, the run stops (exit 3) and app
changes wait for the next start of the head unit.

## Tests

```sh
sh deploy/test/run.sh                # in Docker, as root: the unit's code on Node 8.16.2 (MGU_TEST_UNIT_NODE); MGU_TEST_ONLY=testKit,... runs those test functions only; MGU_TEST_INSTALL_EXE=<file> runs an mgu-install executable in place of the script
node tools/test/run.js               # the linker and packer; sh tools/test/run.sh: on Node 8.16.2
MGU_TEST_NODE_VERSION=8.9.4 sh deploy/test/run.sh   # both run.sh: on Node 8.9.4
make -C deploy/wipe-guard test check-target   # the crash wipe guard's boot check and helper; its library's build and checks
```

They run offline, against a fake root.
