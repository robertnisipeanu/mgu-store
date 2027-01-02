# mgu-render changelog

## Unreleased

- No changes on the head unit: a stopped build ends.

## 0.8.9

- Keep the current gradient when an app sends an empty update and release pipe handles if input setup fails.

## 0.8.8

- On iDrive 8, adjusting the temperature keeps the Store and other foreground-tracked native layer apps visible. Opening Climate Control still hides them.

## 0.8.7

- Recover from interrupted display connections and failed frame reads. Release unused video buffers when the stream changes format.

## 0.8.6

- Reject a change in frame dimensions during replay. The test installer checks the head unit and the installed build before restoring the Store.

## 0.8.5

- iDrive 7: layer apps hide for a camera or video surface only while it has a picture, as on iDrive 8, not whenever it is visible. On a G05, `dasvideo` keeps surface 0x198 visible from boot with no picture, which left every layer app's page black.

## 0.8.4

- BMW's Notifications page has its black background when it opens over an app in the `wide-noback` or `wide-noback-tall` layout, instead of the app's picture.

## 0.8.3

- When several app folders have the same display ID, the renderer follows the registered install even if the app manager rewrites its entry in place or stores the user ID as text. The log distinguishes leftover folders from multiple registered owners.

## 0.8.2

- The renderer package includes its GPL-3.0-or-later license, the upstream MIT notice and directions to the matching source.

## 0.8.1

- On smaller iDrive 7 displays, the Store and other rendered apps fit BMW's page and touch follows the picture.

## 0.8.0

- In-page apps can start 12 rows higher on the full-screen page, right under BMW's title bar (`wide-noback-tall` layout, 1920×644), with BMW's Home tab over the box's top-left corner; the other layouts stay as they are.

## 0.7.0

- In-page apps can have the whole width of the screen under the title bar, with or without BMW's back arrow (`wide` and `wide-noback` layouts); every other app keeps its page as it is.

## 0.6.34

- On iDrive 8, apps can use the controller gate in Hmi8 and hold individual controls when the gate supports it.

## 0.6.33

- Up to 64 apps connected at once, so a head unit with many kit apps installed (each stays connected from its
  start) still lets the Store and every other app connect.
- Cached layers (LAYER) share 128 MiB among the apps not on screen, by the rules of the other shared room: the app
  on screen gets room by freeing what apps seen least recently hold, and those connect again once shown. The app on
  screen gets every layer it sends, past 128 MiB once no other app holds any. A layer the GPU refuses frees apps
  ranked below, as fonts and pictures do.
- A layer app that has not asked to show for 10 s gives up its buffers (w × h × 4 bytes each: about 5.5 MB at
  1920x720, 8.8 MB at 2880x764), except the 4 hidden apps on screen most recently; display-bridge apps keep theirs.
  Once it asks to show, its newest frame is drawn into new ones.
- A client silent for 1 s has its emptied receive buffer cut back to 256 KiB.
- Apps share a glyph atlas only when its pixels (their CRC-32) are the same too: two apps that give one id and size
  to different glyphs each draw their own.

## 0.6.32

- An app on screen draws all its text, ramps and pictures whatever other apps hold and in whatever order they
  started. Glyph atlases, ramp rows and images are shared by all apps; when the app on screen needs room, the apps
  seen least recently have everything freed. Such an app keeps its last frame on screen and is disconnected once it is
  on screen (every client then sends everything again): at once if it was freed in the background, otherwise when the
  app that took its room is not on screen above it. Display-bridge apps included; their picture is never freed while
  they are on screen. An app is refused only past its own limits.

## 0.6.31

- The native foreground gate runs on every head unit software: on vsomeip 3.1, and on vsomeip 2 from 2.10 on (the
  oldest iDrive 7 software has 2.10 or 2.14; current software carries a vsomeip 2 layer over vsomeip 3), with the
  libstdc++ of the oldest software (GCC 5), so the Node gate is gone: foreground_gate.js only starts the native
  gate, for a renderer still running with a configuration that names it. A description without the HMI's notify
  event still reports the app in front, and a gate that cannot run on the unit counts as unavailable, so the apps
  show their own screens.

## 0.6.30

- The foreground gate is a native program on the unit's vsomeip, in place of the Node one: it watches only the apps the HMI shows, reports the app in front sooner after the renderer starts, and takes about 12 MB of memory instead of 77 MB. Units without vsomeip 3.1's libvsomeip3, or where the native gate cannot run (an older libstdc++), keep the Node gate.
- Decodes PNG pictures and inflates compressed glyph atlases itself for apps that send them that way (X_PNG,
  X_ATLAS_Z; X_READY caps 512), so an app's first screens show their icons and text without decoding them in
  JavaScript. Apps that send pixels keep working as they are.

## 0.6.29

- Keeps the renderer service stable on the head unit across restarts and Store navigation.

## 0.6.28

- Uses less GPU, video memory (especially for Chinese, Japanese and Korean fonts), and idle CPU, and installs a smaller binary.

## 0.6.27

- Uses less memory and idle CPU while keeping text, images and embedded screens responsive, allocating fallback buffers and font pages only as needed. Reclaims gradient and font resources cleanly when apps close.

## 0.6.26

- A frame that repeats the one on screen, with nothing it draws changed since, is not drawn and shown again; the app still gets its next tick. The app client's `alive()` tells mgu-render an app is running without sending a frame.

## 0.6.25

- iDrive 7: `touch_area = auto` is the whole screen, 0,0,1920,720. Apps may claim any part of the screen, the back column included; a tap no app claims goes to the HMI. `touch_area` in the configuration sets any other area.

## 0.6.24

- Comments in the configuration and source only; no change on the unit.
- Video frame files can be NV12, the layout hardware decoders write (the header's format word 1), so a player hands
  over decoded frames without converting them to I420 on the CPU. X_READY caps 256 (`info.videoNv12` in the JS client)
  tells a player the renderer reads NV12; I420 files stay as they are.

## 0.6.23

- Text stays drawn when several apps with large fonts (Chinese, Japanese, Korean) are open or opened one after another:
  an app's glyphs are freed when it closes.

## 0.6.22

- An app can hold only some parts of the iDrive controller: X_GRAB's second word (1 knob, 2 press, 4 tilt; 0 or left
  out: all three), `grab(on, 'knob')` or `grab(on, ['knob', 'press'])` in the JS client. Where the HMI's gate reads the
  parts (X_READY caps 128, `info.controllerHold`), the others stay the HMI's: a tilt still leaves an app that holds the
  knob and the press. Every other gate holds all three, as before.

## 0.6.21

- Multi-touch: a gesture in a claim keeps every finger until the last one is up; a native app that sends X_FINGERS 1 gets
  each finger with its id (X_FINGER, `fingers()` / `finger` in the JS client, caps bit 64). TOUCH stays the first finger's.
- Touch: a finger whose UP was lost (missing from a report, or down again) is let go before the next gesture with no
  TOUCH; an app that sent X_FINGERS 1 gets X_FINGER cancel (phase 4) for it while the app is on screen.

## 0.6.20

- Build: the build image's tag is a hash of its definition, so builds from different definitions never share an image.
- The car test's `reboot` records the restart for the deploy tool's safe mode before it asks for it.
- Touch and the iDrive controller go back to the HMI as soon as it shows something over an app that takes the input: a popup, the header menu, the voice assistant, or a screen opened from there. The foreground gate follows the HMI's focus on the app's states and reports the app covered once none of them has had it for 150 ms; the renderer then takes the touch divert out and releases `@mgu-renderd-ccu` (`covered by the HMI: <uid>`), and takes them again when the focus comes back (`covered by the HMI: no app`). An app in the HMI's box stays drawn under the popup; an app on a layer is taken off until it goes. Touch and the controller stayed with the app in front: the popup could not be closed, and a screen opened from the header menu answered neither, its touches going to the app hidden under it.
- An app whose picture stays as it was through 4 touches or controller turns in a row (within 10 s) gets neither for 10 s; they go to the HMI, and an app on a layer is taken off meanwhile (`<app>: 4 inputs left its picture as it was - touch and the controller go to the HMI for 10 s`, then `<app>: takes touch and the controller again`).
No changes.

## 0.6.19

- No Remove in the Store: the Renderer stays while the Store is installed.

## 0.6.18

- The page template stops being mounted into the HMI after two boots that mounted it and ended in an HMI failure, with no healthy boot between them: a restart record of recmgr (`hmi.service`) or crashhandler (`HmiMain3D`) written after the mount, read at the shutdown (a drop-in of `var-opt-ro.service`) or at the next boot. A boot counts only on such a record; a switch-off, a restart from BMW's menu, the Store or an update, `systemctl reboot`, a power cut or a slow HMI counts nothing, and an HMI that ran 120 s unbroken with the template clears the count. The HMI then starts with its stock widgets, apps get their layer, and the Renderer's page says `In-page drawing unavailable: the HMI failed with the page template` until another HmiMain3D or template comes. README.md, "The HMI and the page template".

## 0.6.17

- The car-test guide rehearses on any test head unit reached over SSH.
- An idrive7-apps kit app on our socket goes back to the community socket `/run/mgu-renderd/renderd.sock` once another renderer (idrive7-renderd) has listened there for 5 s: its connection is closed, and the kit connects again, to that socket unless an earlier failed try there turned it to ours (`<app>: kit app sent back to /run/mgu-renderd/renderd.sock, which has its own renderer again`). Kit apps came to us whenever idrive7-renderd restarted (each of its updates, a crash) and stayed until mgu-render restarted, drawn for the wrong screen on cars whose display differs. An app that comes back within 60 s is sent again only after 30 s, then 2 min; after a third time it stays. Without another renderer there, and for every app that is not a kit app (the Store included), nothing changes.

## 0.6.16

- The touch divert rule's nft commands run beside the render loop, never in it: the renderer keeps drawing, answering apps and beating to its guard while nft works. An nft run that takes longer than 10 s is stopped and counts as failed. A failed load is logged once and tried again every 5 s (`touch: loading the nft rule failed, touch stays the HMI's; trying again every 5 s`). At exit the guard takes the rule out. A slow nft (over 1.5 s per run) blocked the loop while touch was diverted, so the guard killed the renderer each time an app gave up its touch area; repeated kills hit the service's start limit, and the deploy check after an update failed with `render.sock: EPIPE`.

## 0.6.15

- The journal names the app the iDrive controller is held for and says when `@mgu-renderd-ccu` is bound and released: `controller: held for <app> (@mgu-renderd-ccu bound)`, `controller: held for <app>` when another of its apps takes it over, and `controller: back to the HMI, @mgu-renderd-ccu released (was held for <app>)`.

## 0.6.14

- The touch divert rule goes to nft in a file (`/tmp/mgu-render-nft-*`), and a load counts only when `nft list table ip mgu_render` finds the table afterwards; otherwise the journal says `touch: loading the nft rule failed, touch stays the HMI's` and the load is tried again 5 s later. nftables 0.7 on iDrive 7 units (MainApp 8.2.0; also reported on MainApp 6.5.5) reads a script given as `-` as a file of that name, fails and exits 0: the journal said `touch: diverted`, the table was never there, and no touch reached the Store or its apps.

## 0.6.13

- The car-test kit refuses a branch that requires the next release of a component the kit does not install, and builds a changed mgu-render at the version its release gives it.

## 0.6.12

- The foreground gate maps an RHMI uuid that more than one `oap_<uid>` folder claims (an earlier install's folder left behind) to the install the app manager has registered (`oap_12201/data/apps/<id>.json`), when exactly one of them is registered; otherwise the uuid stays unmapped, so an app still cannot take another app's uuid. A left-behind folder of the Store kept it out of front for good, and its page stayed black under the HMI's title.

## 0.6.11

- iDrive 7: `touch_area = auto` is 84,0,1836,720, the title strip included. With 84,76,1836,644 a tap on an app's own header tab (the idrive7-apps kit draws its tabs there) went to the HMI, which closed the app: black screen. Apps never claim the status icons, so they still reach the HMI.
- `local_conf` (default `/var/opt/mgu-render/mgu-render.local.conf`): a unit's own settings, read after the shipped file and every `-s`. An update replaces `mgu-render.conf`; the local file stays, so a setting changed on the car is no longer lost at the next update. Absent: nothing; a bad line is logged and skipped, the good ones apply.

## 0.6.10

Both changes are for iDrive 8 only (centre display 2880x960); on iDrive 7 the renderer behaves as 0.6.9.

- iDrive 8: layer apps hide for a yield surface (`yield_surfaces`) only while it shows a picture: visible and with a buffer (its `configuration` larger than 0x0). On a G82 the HMI keeps cameraplayer's `SID_VIDEO_DIGITAL_HU` 0x198 visible from boot with no buffer, which hid every layer app for good (the Store kept its widget screens). The renderer logs each yield surface's visibility and buffer size as they change.
- iDrive 8: overlays (`overlay_apps`, empty by default): a root client with a listed app id stays shown over the yield surfaces, is never closed by a touch on the HMI, gets touch first and may claim outside `touch_area` (the climate bar), and its layer is put back on top when another app's layer goes on the screen. While an overlay claims, the touch rule and the firewall's accept go in again every 10 s. On iDrive 7 a listed app is an ordinary app (logged).

## 0.6.9

- The foreground gate finds the HMI's `RemoteHmiApplication` description on iDrive 7 firmware that keeps it elsewhere: after `/usr/lib/oap-mainapp/src-gen/` and the iDrive 8 one, `/usr/lib/oap-mainapp/src-gen/someip/`, then the copy MainApp's installer writes for each app whose manifest names the interface (`/var/opt/public/oap/oap_<uid>/someipInterfaces/`, the one with the most instances).
- With no description anywhere, the gate says so (`unavailable`) and is not started again. mgu-render/1 apps it gates are offered no mode, so they keep their own screens (the Store its widget screens); those connected before are disconnected once and get that on their next connection.

## 0.6.8

- `render_check.js`, the deploy tool's check after an update (`check` in `component.json`; needs mgu-deploy 0.6.9): a client connects to the renderer's socket and must get its native answer (X_READY, then READY with a screen size); 20 s later the service must still run with no restart, and a second connection must get READY again. It draws nothing. A renderer that fails it goes back to the version before, at the install or at the next start of the head unit.

## 0.6.7

- A layer app's layer goes onto the centre screen through a connection made for it and closed again (`src/relist.c`), never through the renderer's own long-lived one. Winston applies a screen's `add_layer` to the layer list as the calling connection last saw or set it, so a connection open a while dropped every layer other programs (the HMI, another renderer) put on the screen since. The new connection sees the list as it is: our layer goes on top and every other layer stays.
- When another program sets the screen's layers without ours, Winston says so (the layer's `screen` event) and the layer goes back on top: at once while the app is shown, at its next show otherwise. Taken off more than 10 times in 10 s while shown, it goes back at its next show (journal: `layer taken off the screen`).

## 0.6.2

- `fps` and `fps.<app>` (0): the frames a second an app that asks for a rate (FPS) gets, in place of the rate it asks; for every such app, or for one (`fps.robertn_store = 30`). Display-bridge apps ask for none and are not paced by it.
- While `/run/mgu-render/stats-log` exists, each step of an app's frames and touches goes to `/run/mgu-render/trace.log` (`<us> R <step> <n> <app>`, CLOCK_MONOTONIC): touch in and forwarded, TICK sent, frame received, draw start and end, commit, the HMI's frame callback; `tools/car-test/trace.js` lines it up with the Store's.

## 0.6.1

- The HMI page template, its folder and the boot's copy of the HMI's widgets are made readable by the HMI's user (0644 files, 0755 folders) whatever umask the install or the boot runs with. An install that ran with umask 077 left the template readable by root only, and the HMI, which runs as its own user, showed the app's page empty. An install whose template is in place for its HmiMain3D makes it readable without making it again, and each boot copies it readable.

## 0.5.1

- A zero-copy frame is committed once its GL commands are flushed (`glFlush`), relying on the GPU driver's implicit sync, so the renderer's loop is not held while the GPU draws; `embed_finish = 1` waits for the GPU (`glFinish`).
- A display-bridge app's frame (DOOM) on zero-copy is uploaded at its own size and scaled into the GPU buffer by GL, to the nearest pixel, black around it.
- While `/run/mgu-render/stats-log` exists, an embed app's stats line has the HMI's frame callbacks in that second and the time from commit to callback.

## 0.5.0

- Embed frames are drawn straight into GPU buffers the HMI's compositor shows (zero-copy): three linear XRGB8888 dmabufs from GBM (`libgbm.so.1`, loaded when needed), each the texture of an FBO, given to the compositor with `wl_drm`'s `create_prime_buffer`. Used when the compositor offers `wl_drm` v2 with PRIME and XRGB8888 and the renderer's EGL imports dmabufs; otherwise frames are read back into its shared memory as before, and so until mgu-render restarts once the compositor refused the buffers (a `wl_drm` protocol error; mgu-render reconnects at once) or they could not be made. The journal says `embed: zero-copy` or `embed: readback fallback (<why>)`, and lists the compositor's globals. `embed_zero_copy = 0` reads back always.
- With zero-copy, display-bridge's apps' pixels go into the GPU buffers too (drawn by GL as a picture): the HMI's compositor shows a GPU buffer with red and blue swapped once the surface id has shown a shared-memory buffer in that HMI run.
- Embed frames are drawn top-down, so a readback is one copy (no rows turned); anti-aliased edges can differ from 0.4.0's by a few levels.
- `tick_early` (on): an embed app gets its TICK once its last frame is drawn and no drawn frame waits, so it builds frame N+1 while the HMI shows frame N; that frame is drawn while the compositor still has the one before and committed at its frame callback.
- `readback_pbo` (on): the readback goes through a pixel buffer (GLES 3) and is copied into the compositor's buffer just before that frame is committed.
- STATS has a fourth word for native apps (1: the frames were drawn zero-copy), X_READY's caps have 32 (embed zero-copy), and while `/run/mgu-render/stats-log` exists each shown app's frames a second, render time and frame path are logged once a second.

## 0.4.1

- The HMI page template is made when mgu-render is installed or updated (`mgu-render-hmi.sh --build`, the deploy tool's `postInstall`; needs mgu-deploy 0.6.1), at low priority for at most 120 s, never before the HMI: `mgu-render-hmi.service` only mounts a template made for the installed HmiMain3D, the generator and the surface id, else leaves the stock widgets, so the HMI and the cluster's map start without waiting for it. An install whose boot-time build never finished gets its template with this update; embed is offered from the next start of the head unit.
- `/var/opt/mgu-render/status.json` says how the last build went: `template` `ok`, `building` or `failed`, the `stamp` it was for, the `reason` and, when it failed, `problem` (`In-page drawing unavailable: <reason>`), which the Store shows on the Renderer's page (mgu-updater 0.8.1, Store 0.9.7). A build the generator refuses (identifiers it cannot find in this HmiMain3D) is not tried again until the stamp changes; any other failure (the time limit, a signal, memory or disk) is tried again at the next install.

## 0.4.0

- Video, from IterioDev mgu-renderd 1.2.0 protocol 4, for third-party apps in the iterio and native dialects: a player writes decoded frames (I420, up to 2048×2048, BT.601 or BT.709, limited or full range) to `/dev/shm/mgu-video-<name>` in up to four slots; the app names the file (VIDEO 13, DROP_VIDEO 14) and draws op 19 where the picture goes, fitted into the box with its aspect kept and a corner radius, under and over its other ops. Each new frame draws the app's last frame again without a message from the app; a shown app still sends at least one message a second, as IterioDev's kit does. Only `/dev/shm/mgu-video-*` regular files of the app's uid, root or `nobody` (IterioDev's mgu-ytplay) are opened (no links); others get an ERROR. A video counts w×h×3 bytes towards limits of its own, 12 MiB an app and 32 MiB all apps; a frame size past them is logged and the frame shown before stays. A frame the file is too short for draws the frame shown before, and the app is not redrawn for it until seq changes. READY's version is 4, X_READY's caps have 16 (video), and `js/mgu_render_client.js` has `video()` and `videoOp()`. Video streams from IterioDev's kit, which its YouTube app (IterioDev/car-apps) draws with, replay unchanged (`make test`).

## 0.3.1

- iDrive 8: an app's screens drawn by the renderer show there (the renderer finds which app is in front on its HMI).

## 0.3.0

- display-bridge's apps (mgu-apps DOOM, draw_gallery, display_bridge_demo) draw through mgu-render, unchanged: it speaks display-bridge's protocol DBR1 (`src/dbr.c`; a connection whose first bytes are its magic) on display-bridge's socket `/dev/shm/display-bridge/bridge.sock`, a link to its own while nothing else listens there. Their frames (INDEX8 with a palette, XRGB, ARGB, RGBA; whole or in regions) go into a pixmap drawn fitted into the HMI page's box as display-bridge places them, each answered PRESENTED or DROPPED; touch on the picture comes as their TOUCH in frame pixels.
- Embed mode draws a frame as soon as it comes and commits it at the compositor's next frame callback (four buffers), so a frame is ready the moment the HMI is; display-bridge's apps' frames are written into the buffer on the CPU, with no GL readback.
- display-bridge's own units (`display-bridge.socket`, `.service`, `-hmi.service`) stand down while mgu-render is installed (a drop-in with `ConditionPathExists=!/var/opt/mgu-render/current/mgu-render`, from the next head-unit start): one embed provider, one page template, one foreground gate. Uninstalling mgu-render removes the drop-ins.

## 0.2.0

- Its own socket, `/run/mgu-render/render.sock`. The community renderers' socket `/run/mgu-renderd/renderd.sock` is a link to it while no other renderer is installed (none of `shared_yield`'s unit files present): made by the socket unit at its start (`mgu-render --share`) and kept by the daemon every 2 s, removed when another renderer is installed, never replacing or removing anything that is not that link but a socket nobody listens on while no other renderer is installed (0.1's own, left when its socket unit restarts). Needs mgu-deploy 0.4.0. Upstream's and IterioDev's renderers take the path at their start; mgu-render takes it back once they are removed.
- Layer apps on ivi layer `0x4d520000 + slot` and surface `0x4d520100 + slot`, apart from the community renderers' `0x4d47…`.
- Touch divert in its own table `ip mgu_render`, ports 30570 in and 30571 out; on `lo` re-injections from IterioDev's renderer (30569) and ours (30571) go on to the HMI. The unit deletes only that table when it stops.
- The controller gate's event socket `@mgu-renderd-ccu` is bound only while an app grabs, and its file touched only while that socket is ours: upstream's renderer keeps the controller for its apps.
- An update leaves a running daemon running (`keepRunning`); the new version runs from its next start.
- `js/mgu_render_client.js` connects to the own socket, then to the community one when nothing listens there.
