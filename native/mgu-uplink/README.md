# mgu-uplink

Internet for chosen apps through a USB network adapter, an LTE stick, a
USB-tethered phone or Wi-Fi, and for nothing else on the head unit.

The service brings up the device's interface as `vethuplink` (Wi-Fi keeps
`wlan1`, below), gets an address from the device by DHCP, and routes only
the configured uids through it:

| What | Where |
|---|---|
| Address | on `vethuplink`, without a prefix route in the main table |
| Routes | table 110: the lease's subnet and a default via its router, MTU 1280 (the link's when smaller); `unreachable default` while offline |
| Rules | pref 1100 `from <lease address> lookup 110` and per-uid DNS rules, 1101 `uidrange U lookup main suppress_prefixlength 0` (car networks), 1102 `uidrange U lookup 110` |
| Firewall | `table inet mgu_uplink`: only the allowed uids leave through `vethuplink` (and the Wi-Fi interface while Wi-Fi is on), nothing connects in but the lease's router to port 8470 of the lease address (mgu-updater's phone page: on a phone's hotspot or USB tethering the router is the phone), nothing is forwarded; plus one `oifname "<interface>" accept comment "mgu-uplink"` per interface at the top of the unit's `ip filter output` chain |
| Lease for apps | `/var/opt/public/oap/oap_<uid>/data/uplink.json` per allowed app, `/run/mgu-uplink/lease.json` for everyone: `{interface, ip, prefix, router, dns[], leaseSeconds, updated}`, present only while online; an app's file is rewritten when the lease changes, so its `updated` is when it last changed |
| Device state | `/run/mgu-uplink/status.json`, below |

The unit's default route, main table and resolver are not touched. The unit's
resolver does not reach the internet: allowed processes resolve names through
the lease's `dns` servers. While the uplink is down they get `EHOSTUNREACH`.

The default uses the DNS servers supplied by the current network. Settings →
DNS in the Store or on the phone page can select one IPv4 resolver for all
uplink apps and connections. Network restores the current DHCP servers even
when internet access has failed. The unit's system resolver stays untouched.

When diagnostics and the uplink share a subnet, sockets bound to the lease
address use the uplink. On kernels with port-specific routing, unbound TCP
and UDP queries to port 53 of the lease's IPv4 DNS servers also take the
uplink for allowed uids. Other ports at the same address keep the car route.

On kernels without protocol and port selectors, the lease includes an
optional `dnsSource` (the lease's IPv4 address). Clients such as the updater
bind their DNS sockets to it. Unbound queries on these kernels follow the
car route when the networks overlap.

A stop removes everything above and leaves the unit as before the start.
`mgu-uplink clean` does the same removal by hand while the service is stopped;
`mgu-uplink status` shows what is in place.

## Uplinks

The service takes the first usable device, in this order, and checks again
every 2 s:

| Kind | Devices | How |
|---|---|---|
| `wifi` | a saved Wi-Fi network in range (a phone's hotspot, an access point), while Wi-Fi is on | the unit's radio, `wlan1`, or without `wlan1` the car's `wlan0` (below) |
| `usb` | a USB Ethernet adapter the kernel drives (`asix`, `ax88179_178a`, `smsc95xx` on the unit), for example an AX88179 cabled to an LTE router | the kernel's interface |
| `usbecm` | a CDC-ECM stick: a Huawei HiLink stick (E3372h, `12d1:14db`/`14dc`) or any other ECM device | usbfs; a stick still presenting its install CD-ROM (`12d1:1f01`) is switched into network mode |
| `rndis` | an Android phone in USB tethering: most phones | usbfs, RNDIS |
| `ncm` | an Android phone in USB tethering presenting CDC-NCM: Pixel 6 and later | usbfs, NCM |
| `iphone` | an iPhone with Personal Hotspot on | usbfs: taken from the car's media daemon and paired (below) |

`uplink = netdev:<ifname>` in the config uses that existing interface
instead, under its own name.

A device earlier in the order is preferred: while the uplink runs on a
phone, a stick plugged in (or Wi-Fi joining) takes over within 5 s, and the
phone comes back when the stick is unplugged. One group can be tried
first (`preferred`, set by the Store through the `prefer` request): `wifi`,
`usb` (`usb` and `usbecm`) or `phone` (`rndis`, `ncm`, `iphone`); the
other groups follow as fallbacks, each kind in the order above. An unplugged
device ends its link, the service waits for the next one, and devices can
be swapped while it runs. A USB device that a kernel driver or another
process holds is left alone, except an iPhone, which the uplink takes from
the media daemon: so an iPhone is taken only while nothing ranked higher,
Wi-Fi to its hotspot included, is there.

### Phones

Android: plug the phone in and turn on Settings → Network → Hotspot &
tethering → USB tethering (most phones turn it off again when unplugged).

iPhone: turn on Settings → Personal Hotspot, plug the phone in and unlock
it. The first time, the phone asks "Trust This Computer?": tap Trust and
enter the passcode. Until then `status.json` says `trust-needed` with
`"Tap Trust on the iPhone and enter its passcode"` (or `"Unlock the
iPhone"`). After that the phone is paired with the unit and does not ask
again.

A phone that has forgotten the unit (Settings → General → Transfer or
Reset iPhone → Reset Location & Privacy) is paired again. The unit's
pairing identity is kept in `/var/opt/mgu-uplink/pairing/host.json` (root
only), which updates keep; deleting it makes the unit a new computer for
every phone. When the owner answers "Don't Trust", the phone goes back to
media and is left alone until it is plugged in again.

While tethering, the iPhone is a network device, so USB media playback from
that phone stops; it resumes when tethering ends. iOS's USB Restricted Mode
cuts USB data after an hour locked unless Settings → Face ID & Passcode →
Accessories is on.

The iPhone takeover follows IterioDev's `ipheth-tether`; the Store does not
install that tether (deploy/README.md, "IterioDev's App Manager").

#### Phones over USB switched off

Taking a phone has a cost: an iPhone taken for its hotspot is no media
device, so USB audio from it stops, and each time it is plugged in while
it does not trust the unit, it asks "Trust This Computer?". It is taken
whether Personal Hotspot is on or not. With phones over USB switched off
(`usb_phone = off`, or the Store through `usb-phone`), the uplink leaves
every phone alone: no Android phone's USB tethering is used, and no iPhone
is taken from the media daemon, switched to configuration 4 or paired, so
the car keeps it for media, iAP2 and wired CarPlay. USB Ethernet
adapters, CDC-ECM sticks and Wi-Fi are used; a stick that presents RNDIS
or NCM counts as a phone and is left alone too. Switched off while the
uplink runs on a phone, that link ends at once as an unplug ends it (an
iPhone goes back to the media daemon) and the uplink goes on with the next
device; switched on again, a phone plugged in is taken at the next scan.

### Wi-Fi

The unit joins a saved Wi-Fi network (a phone's hotspot, an access point)
with its own radio, and the uplink uses it like a plugged-in device. Wi-Fi
is off until switched on (`wifi = on`, or the Store through `wifi-enable`).
Off means only that the uplink does not use Wi-Fi: the radio, and the
car's own Wi-Fi, hotspot and wireless CarPlay, stay as they are.

The radio is `wlan1` on iDrive 7 and iDrive 8, joined by our own
wpa_supplicant (`mgu-wpa`, beside `mgu-uplink`: upstream 2.10 with
[`wpa/wpa-mgu-sme-connect.patch`](wpa/wpa-mgu-sme-connect.patch), which
the unit's driver needs, and
[`wpa/wpa-mgu-save-freq-list.patch`](wpa/wpa-mgu-save-freq-list.patch),
which saves a network's 2.4 GHz-only `freq_list` in `wpa.conf`). The uplink takes `wlan1` only while the car does
not use it (as an access point, for P2P, or through its own supplicant or
connman), and gives it back when the car starts using it; Wi-Fi is then
`unavailable`, with the reason. After 5 failures in a row to start, Wi-Fi
is `failed` until it is switched on again, the unit wakes from sleep or the
service restarts; `wlan1` lost under our wpa_supplicant (the car blocking
the radio, the driver reloaded) is taken again after the same waits but
never counts as the last failure. A wpa_supplicant that stops answering on
its control socket is started again. After the unit wakes from sleep, a
wpa_supplicant that is only searching scans once.

On NXP units an up station keeps the `moal` driver in use even while
disconnected. Sleep handling starts at the first boot with the service
in the recovery manager's list. Before `sleep.target`, `mgu-uplink-sleep.service` asks the
uplink to release its station. It waits up to half a second for a reply.
Its runtime directory keeps the uplink from taking the station again
until the unit finishes its sleep scripts, including the driver reload.
The Wi-Fi setting and saved networks stay in place.

While the unit starts, a radio the car also uses (the car's `wlan0` below,
or `wlan1` on the same radio as an interface of the car's that is not
switched down) is taken once the car has set its own Wi-Fi up there: one
of its P2P groups (its hotspot, wireless CarPlay or Android Auto; no phone
needs to be connected) is on the radio, or systemd's start-up is over.
Until then Wi-Fi is `unavailable` ("waiting for the car's Wi-Fi to start").
A check that fails, or a unit up for 4 minutes, holds nothing back, and a
radio of its own is taken at once.

Each time the car powers its Wi-Fi on (at start-up, and after it was
switched off, as around sleep), the car's devicemanager has connman power
both Wi-Fi and P2P, and switches the car's Wi-Fi off when either fails.
connman gives P2P 5 seconds to bring its groups up; groups that come later
leave it unable to power P2P again until the unit restarts. So a radio the
car also uses is taken, and the car's supplicant gets our networks and
scans, only once connman signals P2P powered (its `Powered` property is
true from the start of the attempt). `Powered` true for 10 seconds counts
too: the signal came before the uplink ran. After wake, even if the car
kept `wlan0`, the uplink waits for P2P before scanning or starting a join.
An existing connection stays up. During the wait, an unfinished join is
cancelled and Wi-Fi without a connection shows `unavailable` ("waiting for
the car's Wi-Fi to start"). The wait ends after 2 minutes, or at once when
connman can't be asked (not on the bus, or an error); one too busy to
answer is waited for.

On NXP units, connman reports one Wi-Fi power state across the separate
radios for `wfd0` and `wlan1`. During the first 15 seconds after uplink
startup or wake, the uplink defers clearing its station's software block
while the car's `wfd0` radio also has one. This gives the car time to
power its own radio first. The uplink never clears the car's block.

Saved networks are in `/var/opt/mgu-uplink/wifi/wpa.conf`, in a folder only
root can read; a network is saved once it was joined with the password
given. WPA2 and WPA3 personal (passwords of 8 to 63 printable characters)
and open networks; no enterprise (EAP). A password or a printable-ASCII
network name with a `#` after an odd number of `"` is refused: wpa.conf
can't keep it. A wpa.conf wpa_supplicant can't read is moved to
`wpa.conf.bad`, and Wi-Fi starts without saved networks.

#### Without `wlan1`: the car's `wlan0`

iDrive 7 units with the Broadcom chip (`bcmdhd`) have no `wlan1`. On them
the unit joins on the car's own `wlan0` through the car's wpa_supplicant
(`wifi.backend` `car-supplicant`), while the car's hotspot and wireless
CarPlay keep running. Our networks are added to the car's supplicant only
while Wi-Fi is on and are never written to its configuration. `wlan0`
stays up or down as the car has it: the uplink turns only its IPv6 off,
and puts that back. Wi-Fi is `unavailable` while the car uses `wlan0`
itself, or while the car's Wi-Fi is switched off. When the car's
supplicant starts again (a new unique bus name), our networks, gone with
it, are added to the new one. WPA2 personal and open networks; WPA3-only
networks can't be joined.

The car's supplicant makes no scans of its own while the car's wireless
CarPlay and Android Auto keep its radio busy, so while Wi-Fi is not joined
the uplink has it scan for the saved networks: at once, then after 10 s,
20 s, 40 s, 80 s and every 2 min, starting over when Wi-Fi is switched on,
joined or left, and when the unit wakes from sleep; the car's Wi-Fi
coming into use or out of it (below) keeps the spacing. Each of these
scans first covers the channels the saved networks were last joined on. A
saved network that a scan finds, a `wifi-scan` request's too, is joined.

#### The band

Wireless CarPlay and Android Auto use the car's 5 GHz Wi-Fi when they can,
and share the radio with a network the uplink joins on the same band. So
with **Allow 5 GHz** off (`wifi_5ghz = off`, the default; the `wifi-5ghz`
request), a network seen on 2.4 GHz is joined on 2.4 GHz only. A network
seen on 5 GHz only (an iPhone's hotspot with Maximize Compatibility off) is
still joined there (`wifi.fiveOnly`), and one that does not join on
2.4 GHz within 20 s is joined on either band. With Allow 5 GHz on, a
network is joined on either band.

#### While the car's Wi-Fi is in use

The car's Wi-Fi is in use while one of its P2P groups (its hotspot,
wireless CarPlay or Android Auto) on the same radio as the Wi-Fi interface
has received data in the last 30 s: a phone or another device is on it,
joining it, or was a moment ago. Every scan on that radio takes time from
the car's groups (on the Broadcom chip, also a scan of the other band:
it switches its two cores between modes for it), so while Wi-Fi is not
joined:

- the supplicant makes no scans of its own (on `wlan0` our networks are
  turned off in the car's supplicant; on `wlan1` our wpa_supplicant is
  told to disconnect);
- the search on `wlan0` (above) scans, off the groups' band, only the
  channels the saved networks were last joined on and, with the groups on
  5 GHz, 2.4 GHz channels 1, 6 and 11: one short scan at a time on its
  usual spacing, never a whole band. With no such channel, or the groups'
  band not known, it makes no scans (`wifi.paused`: `carplay`,
  `android-auto` during a wireless session).

A `wifi-scan` request and a `wifi-connect` still cover every channel, and a
joined network stays joined. A group on another radio (its interface on
another wiphy, `/sys/class/net/<if>/phy80211`) holds nothing back; one
whose radio can't be read counts as on the same radio.

### status.json

`/run/mgu-uplink/status.json` (0644, present while the service runs), for
the Store and the phone page:

```json
{ "device": { "kind": "iphone", "name": "Apple Inc. iPhone" },
  "state": "trust-needed", "error": "Tap Trust on the iPhone and enter its passcode" }
```

`pagePort` (8470) is the port the lease's router may open on the lease
address, for mgu-updater's phone page. With `uplink = auto`, also `wifi`, `usbPhone` (whether phones over USB are
taken), and `preferred` while a group is preferred:

```json
{ "device": { "kind": "wifi", "name": "iPhone - Mario" }, "state": "online", "error": null,
  "preferred": "wifi", "usbPhone": true,
  "wifi": { "enabled": true, "link": "online", "ssid": "iPhone - Mario", "ip": "172.20.10.2", "signal": -45,
    "networks": [ { "ssid": "iPhone - Mario", "signal": -40, "secure": true, "saved": true, "current": true } ],
    "saved": [ "iPhone - Mario" ], "scanning": false, "error": null } }
```

| `wifi.link` | |
|---|---|
| `off` | Wi-Fi is switched off |
| `unavailable` | no Wi-Fi interface, the car uses it, or the car's Wi-Fi is still starting (`error` says which); left alone |
| `failed` | `wlan1` or wpa_supplicant did not start (`error`); tried again later (`error` says when), after 5 failures in a row not until switched on again or the unit wakes |
| `idle`, `scanning`, `connecting` | not joined; `ssid` is the network being joined |
| `connected` | joined `ssid`; the uplink uses another device, or waits for DHCP |
| `online` | the uplink has a lease through it (`ip`) |

`networks` is the latest scan (the strongest per name, at most 20,
strongest first), `saved` the saved names, `scanning` true for 8 s after a
scan request or a switch-on, `signal` dBm, `backend` what joins (`mgu-wpa` or
`car-supplicant`) while Wi-Fi is on and there is a radio, `paused`
(`carplay`, `android-auto`) while no scans are made on their own during that
wireless session, `freq` the frequency (MHz) of the access
point joined when known, `allow5ghz` the Allow 5 GHz setting and `fiveOnly`
true while joined on 5 GHz, with Allow 5 GHz off, to a network not seen on
2.4 GHz. `error` keeps a failed join until the next request, with why it
failed: `could not join … (wrong password)` (the 4-way handshake failed),
`(association rejected, status N)` or `(authentication rejected, status N)`
with the status code the head unit's Wi-Fi reported, `(association timed
out)`, `(not found)` (the latest scan did not see the network) or `(timed
out)` (seen, but not joined in time, with none of those). Through the
car's wpa_supplicant (`car-supplicant`), which reports no authentication
status and no association timeout, an authentication refused or an
association timed out shows as `(timed out)` or as the association's status.

| `state` | |
|---|---|
| `searching` | no usable device (`device` null) |
| `connecting` | the device is being set up, or waits for its DHCP lease; `error` may say why (`"Personal Hotspot is off"`) |
| `trust-needed` | an iPhone waits for its owner to tap Trust and enter the passcode, or to unlock it; `error` says what to do |
| `busy` | another driver or process holds the device, or the owner declined Trust on the iPhone (until it is plugged in again); it is left alone |
| `online` | there is a lease |
| `error` | setting the device up failed (`error`); it is tried again after 2 s, then after twice as long each time up to 15 s (an iPhone after 15 s) |

`kind` is one of `usb`, `usbecm`, `wifi`, `rndis`, `ncm`, `iphone`,
`netdev`; `name` is the device's manufacturer and product strings, for
`wifi` the network's name.

### Requests

`/run/mgu-uplink/ctl.sock` (root only, 0600): one JSON object and a newline
in, one JSON line back, one request per connection. The Store talks to the
updater only, which relays these; `status.json` shows the results.

| Request | |
|---|---|
| `{"op": "prefer", "kind": "phone"}` | the group tried first (`wifi`, `usb`, `phone`; `""` for none); takes effect within 5 s |
| `{"op": "dns-set", "server": "network"}` | restore DHCP DNS, also while offline |
| `{"op": "dns-set", "server": "<IPv4>", "lease": "<updated>"}` | select a resolver tested on this lease |
| `{"op": "wifi-enable", "on": true}` | Wi-Fi on or off; on also scans at once, as `wifi-scan` does |
| `{"op": "wifi-5ghz", "on": true}` | Allow 5 GHz: joins on either band (The band, above) |
| `{"op": "usb-phone", "on": false}` | phones over USB taken or left alone (Phones over USB switched off, above) |
| `{"op": "wifi-scan"}` | scan now |
| `{"op": "wifi-connect", "ssid": "…", "psk": "…"}` | join a network, with its password; saved once joined. Without `psk`: a saved network, or an open one |
| `{"op": "wifi-forget", "ssid": "…"}` | forget a saved network |

The reply is `{"ok": true}` or `{"ok": false, "error": "…"}`. `prefer`,
`wifi-enable`, `wifi-5ghz` and `usb-phone` are kept in `settings_conf`. A password goes to wpa_supplicant
only: no log line, reply or status names it.

## Config

The shipped [`mgu-uplink.conf`](mgu-uplink.conf) holds the defaults and is
replaced by every update. The unit's own settings go in
`/var/opt/mgu-uplink/mgu-uplink.local.conf` (same keys; each one given there
replaces the shipped value, except `uids`, which adds to it), which updates keep.
What the Store sets through requests goes in
`/var/opt/mgu-uplink/mgu-uplink.settings.conf`, read after the local conf
and kept by updates; only `preferred`, `wifi`, `wifi_5ghz`, `dns` and `usb_phone`
are read from it.

| Key | Value |
|---|---|
| `apps` | OAP app names, resolved through `oap_12201/security/uids.txt` every 5 s |
| `uids` | numeric uids of non-app processes (the shipped list is empty); a local `uids` adds to the shipped one; 0 is refused |
| `uplink` | `auto`, or `netdev:<ifname>` for an existing interface (no Wi-Fi, no `preferred`) |
| `preferred` | `wifi`, `usb` or `phone`, tried first; empty (shipped) for the order above; any other value is logged and ignored |
| `wifi` | `on` or `off` (shipped) |
| `wifi_5ghz` | `on`: Wi-Fi joins on either band; `off` (shipped): on 2.4 GHz only where a network is seen there |
| `dns` | `network` (default) or one IPv4 address selected through the Store |
| `usb_phone` | `on` (shipped): phones over USB are used; `off`: left alone |
| `table`, `rule_pref` | routing table (110) and first rule priority (1100) |

Components that need the internet add themselves without touching the
conf: the deploy tool writes `/var/opt/mgu-uplink/uids.d/<component>`
(numeric uids) or `apps.d/<component>` (app names; an empty file stands
for the app named like the file), one per line, on install and removes it
on uninstall (deploy/README.md, "Internet for selected components"). An
install or removal takes effect within seconds.

`uplink`, `table` and the other keys take effect at the next service
restart; `dns`, `preferred`, `wifi`, `wifi_5ghz` and `usb_phone` set by a request take effect at once.

## Build, install, update

```sh
make -C native/mgu-uplink target    # build/target/mgu-uplink (static linux/amd64) and build/target/mgu-wpa
make -C native/mgu-uplink test      # Linux; on a Mac: test-docker
deploy/hu install mgu-uplink        # build and install over SSH (deploy/README.md)
```

`build/target/mgu-wpa` is built with Docker (linux/amd64), in
Ubuntu 18.04 ([`wpa/Dockerfile`](wpa/Dockerfile)), against the libraries the
unit has: [`wpa/build.sh`](wpa/build.sh) applies the patches to upstream's
`wpa_supplicant-2.10.tar.gz` and builds with the options in
[`wpa/config`](wpa/config) (nl80211, control socket, WPA2/WPA3 personal; no
EAP, WPS, P2P or D-Bus), and [`wpa/check.sh`](wpa/check.sh) checks that it
loads with the unit's libraries.

mgu-uplink is a tool component ([`component.json`](component.json)): the
deploy tool installs it, over SSH from the owner's computer
(`deploy/mgu-install.js first-install`, unless `--no-uplink`), or from the
Store's "Internet uplink" row. `mgu-uplink --version` prints its version.

| Path | What |
|---|---|
| `/var/opt/mgu-uplink/versions/<version>/` | `mgu-uplink`, `mgu-wpa` (our wpa_supplicant), `mgu-uplink.conf`, `component.json` |
| `/var/opt/mgu-uplink/current` | the version in use |
| `/var/opt/mgu-uplink/mgu-uplink.local.conf` | the unit's settings |
| `/var/opt/mgu-uplink/mgu-uplink.settings.conf` | what the Store set (`preferred`, `wifi`) |
| `/var/opt/mgu-uplink/wifi/wpa.conf` | the saved Wi-Fi networks (folder 0700) |
| `/var/opt/mgu-uplink/uids.d/`, `apps.d/` | per-component drop-ins (the deploy tool's) |
| `/etc/systemd/system/mgu-uplink.service` | enabled for `multi-user.target` |
| `/etc/systemd/system/mgu-uplink.target` | enabled for `sysinit.target` |
| `/etc/systemd/system/mgu-uplink-sleep.service` | enabled for `sleep.target` |
| `/etc/recmgr-restartlist.conf` | `mgu-uplink` and `mgu-uplink-sleep` in `[Whitelist]` and `[WhitelistExitSuccess]` |

A first install starts the service at the next boot. An update restarts
it once the head unit has loaded its restart-list entry (until then the
previous version keeps running); allowed processes are then offline for the
few seconds DHCP takes.

## Check it on the unit

The unit's `ip` (busybox) shows neither policy rules nor per-uid routes;
`mgu-uplink status` prints the device state, the preferred kind, Wi-Fi's
state, the lease, the rules, table 110, the firewall and the route to
1.1.1.1 for root and for each allowed uid.

```sh
systemctl status mgu-uplink; journalctl -u mgu-uplink -b
/var/opt/mgu-uplink/mgu-uplink status
cat /run/mgu-uplink/status.json
nft list table inet mgu_uplink; nft -a list chain ip filter output | grep mgu-uplink
ip route | grep -E 'vethuplink|wlan1'    # main table: nothing
```
