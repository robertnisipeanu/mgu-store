# mgu-uplink changelog

## Unreleased

- No changes on the head unit: a stopped build ends.

## 0.7.38

- Show a new Wi-Fi network as saved only after saving succeeds. Apply timeout changes to pending iPhone reads.

## 0.7.37

- Account for scheduling delays in the Wi-Fi status and USB retry tests.

## 0.7.36

- Retry saving Wi-Fi settings without dropping the connection. Preserve phone pairing when the stored identity cannot be read, and follow changes to the preferred connection during startup.

## 0.7.35

- Handle Wi-Fi connection replies that include information elements before the first association. Check imported library versions in the head unit build.

## 0.7.34

- The uplink leaves a radio it shares with the car alone until all of the car's own Wi-Fi for wireless CarPlay and Android Auto is up, at start-up, after sleep and when the car's Wi-Fi is switched on. Joining or scanning before that could keep the car's Wi-Fi from turning on.

## 0.7.33

- On NXP units where both Wi-Fi radios start blocked, the uplink gives the car up to 15 seconds to power its Wi-Fi Direct radio first. This protects wireless Android Auto and CarPlay startup while keeping hotspot access available when the car's Wi-Fi stays off.

## 0.7.32

- On iDrive 7 with Broadcom Wi-Fi, the uplink waits for the car's Wi-Fi Direct to power up after sleep even when `wlan0` stays up. This keeps hotspot searches from interfering with wireless Android Auto and CarPlay startup. A hotspot that stays connected keeps working.

## 0.7.31

- On NXP head units, Wi-Fi starts right away at start-up, after sleep and after an update: the access point and P2P interfaces the driver makes on the uplink's radio count as the car's only while they are switched on.

## 0.7.30

- A radio the car also uses is taken only once connman has powered the car's P2P (for 2 minutes at most). Joining or scanning while the car starts its Wi-Fi, at start-up or after sleep, could leave P2P off, and the car would then save its Wi-Fi switched off, so wireless CarPlay stopped after a drive.

## 0.7.29

- The Store and phone page can select a DNS server for apps without restarting. The default uses the servers supplied by the network.

## 0.7.28

- When wired diagnostics share the uplink's subnet, DNS queries from allowed apps use the uplink on kernels with port-specific routing. On other kernels the lease tells clients which source address to bind for DNS. Other ports at the same address keep the diagnostic route.

## 0.7.27

- When an iPhone disconnects, ending USB tethering leaves the next device plugged into that port alone.

## 0.7.26

- On NXP units the uplink releases its Wi-Fi station before sleep so the car can unload the driver. It waits for the sleep scripts to finish before taking the station again. Wi-Fi wake detection works even when the head unit's date is wrong.

## 0.7.25

- A USB stick or phone that is slow to start, as after the head unit wakes from sleep, comes back sooner: a stick that couldn't be switched out of CD-ROM mode, or a device that couldn't be set up, is tried again sooner and then less often each time; a stick back in CD-ROM mode is switched at once; and DHCP asks for an address more often.

## 0.7.24

- With Allow 5 GHz off, a network kept to 2.4 GHz stays there after our wpa_supplicant starts again or reloads its networks (the head unit started, Wi-Fi switched on, a join that failed): `wpa.conf` keeps the network's 2.4 GHz-only `freq_list` with its `scan_freq`, so it is not set and saved again each time. A network an earlier version saved with only its `scan_freq` is put right once: kept to 2.4 GHz with both lines, or, with Allow 5 GHz on, on every band.

## 0.7.23

- A Wi-Fi network that can't be joined says why: a wrong password, the association or authentication rejected with the status code the head unit's Wi-Fi reported, the association timed out, the network not found, or not joined in time.

## 0.7.22

- The uplink's default route has an MTU of 1280 bytes (the link's when smaller), and TCP sizes the segments it sends from it. On a phone, stick or hotspot that reaches the internet over a smaller MTU than its link and drops what does not fit, connections get through: a TLS handshake with a post-quantum key share (about 1.5 KB) among them, so the updater reaches GitHub there with post-quantum key exchange.

## 0.7.21

- While the car's Wi-Fi is in use on the same radio (wireless CarPlay or Android Auto, a phone joining it, a device on its hotspot, or within 30 s of that) and Wi-Fi is not joined, the uplink keeps the radio's scanning to a minimum: the supplicant makes no scans of its own (on `wlan0` our networks are off in the car's supplicant), and the search for the saved networks scans, away from the car's band, only the channels they were last joined on and, with the car on 5 GHz, 2.4 GHz channels 1, 6 and 11, never a whole band. With no such channel it makes no scans (`wifi.paused` during wireless CarPlay or Android Auto). A scan request and a join the owner asks for still cover every channel.

## 0.7.20

- While the head unit starts, Wi-Fi on a radio the car also uses waits until the car has set its own Wi-Fi up there (its hotspot, wireless CarPlay or Android Auto group, or the end of start-up), so joining does not get in the way of the car's Wi-Fi coming up.
- On units without `wlan1`, the car's `wlan0` stays up or down as the car has it: the uplink only turns its IPv6 off and back on.
- When the car's wpa_supplicant starts again, our saved networks are added to the new one, so Wi-Fi rejoins without a restart.
- Wireless CarPlay or Android Auto on another radio than the Wi-Fi interface leaves the search for saved networks running.
- After the unit wakes from sleep, earlier failures stop holding Wi-Fi back and a searching `wlan1` scans at once; `wlan1` lost under our wpa_supplicant never leaves Wi-Fi failed for good, and a wpa_supplicant that stops answering is started again.

## 0.7.19

- Builds `mgu-wpa` with the standard head-unit compiler/linker flags and reads fresh D-Bus BSS properties on each tick for the car's `wlan0` backend.

## 0.7.18

- The phone itself (the uplink's router, on a phone's hotspot or USB tethering) can open the Store's phone page on the uplink address; nothing else can connect in. `status.json` reports the page's port as `pagePort`.
- Waits for an iPhone's Personal Hotspot carrier before starting USB frames, reads fresh scan ages when auto-joining saved Wi-Fi networks, retries P2P group frequency lookups on each tick during wireless CarPlay/Android Auto, and updates unit firewall accept rules resiliently.

## 0.7.17

- Uses less idle CPU on Wi-Fi and USB links, connects faster when plugging in an iPhone or switching to a preferred uplink, writes saved Wi-Fi networks and settings durably across sudden power loss, and installs smaller binaries.

## 0.7.16

- Uses less CPU while idle by reacting to USB, network and Wi-Fi changes instead of polling as often. Keeps an existing Wi-Fi interface record intact if bring-up fails and cleans up state for removed devices.

## 0.7.15

- The uplink runs in the head unit's slice for standard services, so it does not take CPU time ahead of the HMI.

## 0.7.14

- iDrive 7 with the car's `wlan0`: while Wi-Fi is not joined, the uplink has the car's supplicant scan for the saved networks and joins one it finds, also when the car's supplicant makes no scans of its own. The scans space out over time and start over when Wi-Fi is switched on, joined or left, when wireless CarPlay or Android Auto starts or ends, and after the unit wakes from sleep; each first covers the channels the saved networks were last joined on. During wireless CarPlay or Android Auto they cover only the band the phone is not on.
- A `wifi-scan` request (opening the Store's Wi-Fi page) also joins a saved network it finds.
- `wifi.paused` is set only while no scans for the saved networks can be made.

## 0.7.13

- An app's lease file is rewritten only when the lease changes, not at each renewal of the same lease.

## 0.7.12

- iDrive 7 with the car's `wlan0`: once the car's Wi-Fi is back on after being switched off, Wi-Fi is used again within about 10 s, with no give-back wait. While it is off, the reason shown is "the car's Wi-Fi is off".
- A `wifi-scan` request while Wi-Fi is `unavailable` (outside a give-back's wait) checks again at once.

## 0.7.11

- Switching Wi-Fi on (`wifi-enable`) scans at once, the same scan as a `wifi-scan` request, also during wireless CarPlay or Android Auto.

## 0.7.10

- Switching Wi-Fi on (`wifi-enable`) also scans once, as soon as the supplicant takes requests, so the network list fills without a `wifi-scan` request. During wireless CarPlay or Android Auto that scan waits for the session to end.

## 0.7.9

- No Remove in the Store: the uplink stays while the Store is installed.

## 0.7.8

- With Allow 5 GHz on, the car's supplicant's automatic scans during wireless CarPlay or Android Auto also cover the phone's own P2P group channel(s), not only the other band: a station on the group's channel shares it without taking the radio off it. A home access point on the same 5 GHz channel as the CarPlay group (e.g. 5785 MHz) is joined there instead of on 2.4 GHz. With Allow 5 GHz off, as before.

## 0.7.7

- Phones over USB can be switched off (`usb_phone = off`; the `usb-phone` request; shipped on). Off, the uplink leaves every phone alone: no Android phone's USB tethering is used, and no iPhone is taken from the media daemon, switched to its tethering configuration or paired, so USB audio keeps playing and the phone does not ask "Trust This Computer?". USB Ethernet adapters, CDC-ECM sticks and Wi-Fi are used; a stick presenting RNDIS or NCM counts as a phone and is left alone too. Switched off while the uplink runs on a phone, the link ends as an unplug ends it and the uplink goes on with the next device; switched on, a phone is taken again at the next scan.
- `status.json` adds `usbPhone` (with `uplink = auto`); `mgu-uplink status` shows it.

## 0.7.6

- Wi-Fi prefers 2.4 GHz: with Allow 5 GHz off (`wifi_5ghz = off`, the default; the `wifi-5ghz` request), a network seen on 2.4 GHz is joined there only, through a `freq_list` and `scan_freq` of the 2.4 GHz channels (car's supplicant: `AddNetwork` properties; `wlan1`: `SET_NETWORK`), kept in `wpa.conf`. A network seen on 5 GHz only is joined there (`wifi.fiveOnly`). A join on 2.4 GHz that has not joined after 20 s goes on on every band; a saved network in range on 2.4 GHz but not joined for 40 s is on every band until a restart or a switch of the setting; a supplicant that refuses `freq_list` costs one retry and is not asked again; a saved network on 2.4 GHz only that is out of range is looked for on every channel every 2 min (not during wireless CarPlay or Android Auto). Networks saved before keep joining on any band until seen on 2.4 GHz. A joined network's band changes only once it is left.
- `status.json`'s `wifi` adds `allow5ghz` and `fiveOnly`.

## 0.7.5

- Wi-Fi during wireless CarPlay and Android Auto: while the phone projects over the car's Wi-Fi (the CarPlay or Android Auto daemon connected to the phone, and a P2P group receiving from it), the supplicant's own scans keep off the phone's band. Through the car's supplicant (`wlan0`), our networks get a `scan_freq` of the other band, read from the phone's P2P group's frequency; with the band not known, or a supplicant that refuses `scan_freq`, they are switched off while Wi-Fi is not joined. On `wlan1`, our wpa_supplicant makes no scans of its own while Wi-Fi is not joined. A `wifi-scan` or `wifi-connect` request still covers every channel, a joined network stays joined, and when the session ends everything is as before within 2 s. `status.json`'s `wifi.paused` (`carplay`, `android-auto`) says when the supplicant makes no scans of its own.
- Calls to the car's wpa_supplicant carry D-Bus's NO_AUTO_START flag: a call made while it is not running never starts one.
- `status.json`'s `wifi.freq`: the frequency (MHz) of the access point joined, while it can be read (car's supplicant: `CurrentBSS` and its `Frequency`; `wlan1`: `STATUS`). The log names the network, interface, frequency and band when Wi-Fi joins and whenever the frequency changes.

## 0.7.4

- Wi-Fi through the car's supplicant (iDrive 7, `wlan0`): while the uplink is online on a device that ranks above Wi-Fi (a phone with `preferred = phone`, an adapter with `usb`) and Wi-Fi is not joined, our networks are switched off in the car's supplicant, which then stops scanning every 5 s for a saved network out of range. Those scans took the shared radio off wireless CarPlay's channel and flooded the journal. They are switched on again as soon as that uplink is offline or gone, and for a `wifi-scan` request. They are only ever in the supplicant's memory, and a start adds them switched on. `wlan1` (our own wpa_supplicant) is unchanged.

## 0.7.3

- Wi-Fi on iDrive 7 units without `wlan1` (Broadcom BCM4359, `bcmdhd`): the unit joins on the car's own `wlan0` through the car's D-Bus wpa_supplicant, beside the car's hotspot and wireless CarPlay, with the same requests, saved networks, DHCP, routing and firewall as on `wlan1`. Our networks live only in the car's supplicant's memory, tagged `id_str="mgu-uplink"`, and are removed when Wi-Fi is switched off, the service stops or the car starts using `wlan0` (a network of its own, its Wi-Fi switched off); a start removes the ones a killed run left. `wlan1`, where there is one, is used as before.
- `status.json`'s `wifi.backend` says what joins: `mgu-wpa` or `car-supplicant`.

## 0.7.2

- Wi-Fi: `wlan1` is taken again when the car blocks its radio or sets it down under our wpa_supplicant (connman switching its Wi-Fi off blocks every WLAN rfkill), or when it is created again (the driver is reloaded around suspend). Before, wpa_supplicant stayed `INTERFACE_DISABLED`, every scan failed with `scan: FAIL` and the state showed `idle` until Wi-Fi was switched off and on. A supplicant that ran 2 min is taken again at once, else after the usual 30 s, doubling, up to 5 in a row. A scan that fails so says why.
- Wi-Fi requests wait for wpa_supplicant's control socket ("Wi-Fi is starting"), not only for the process.

## 0.7.1

- Our wpa_supplicant is installed as `mgu-wpa`, and the tool names `mgu-uplink` and `mgu-wpa` in `crashNames`: with deploy tool 0.6.0 a crash of either does not reboot the head unit.
- Whether the car's D-Bus wpa_supplicant has `wlan1` is asked over the system bus directly, with the same 3 s limit; the uplink runs no `dbus-send`.

## 0.7.0

- Wi-Fi: the unit joins a phone's hotspot or another access point through its own radio (`wlan1`, iDrive 7 and iDrive 8), and the uplink uses it like a plugged-in device, with the same DHCP, routing, uid rules, firewall and lease. Our own wpa_supplicant does the association: upstream 2.10 with a patch for the head unit's driver, built with the tool and shipped beside it. Off until switched on (`wifi = on`, or the `wifi-enable` request); off leaves the radio and the car's own Wi-Fi, hotspot and wireless CarPlay as they are. Switched on, `wlan1` is taken only while the car does not use it (an access point or P2P mode, hostapd, another or the D-Bus wpa_supplicant, connman); otherwise Wi-Fi is `unavailable`, and `wlan1` is given back when the car starts using it (not when a check only fails), and taken again no sooner than 60 s later, doubling. A wpa.conf wpa_supplicant can't read is moved to `wpa.conf.bad`. A failure to take `wlan1` or run wpa_supplicant is tried again after 30 s, doubling, and after 5 in a row not until Wi-Fi is switched on again. Saved networks are kept in `/var/opt/mgu-uplink/wifi/wpa.conf` (root only), each once it was joined with its password. From IterioDev mgu-wifi 1.0.0.
- Order: Wi-Fi first, then the USB adapters and sticks, then the phones. A group can be tried first (`preferred = wifi`, `usb` or `phone`, or the `prefer` request); the other groups are fallbacks. A change takes effect within 5 s.
- Requests on `/run/mgu-uplink/ctl.sock` (root only): `prefer`, `wifi-enable`, `wifi-scan`, `wifi-connect`, `wifi-forget`. The `prefer` and `wifi-enable` choices are kept in `/var/opt/mgu-uplink/mgu-uplink.settings.conf` (`settings_conf`, read after `mgu-uplink.local.conf`); a line in it this version can't take is logged and skipped, and earlier versions do not read it, so a rollback still starts.
- `status.json` adds `preferred` and `wifi` (link state, network, address, signal, the networks in range, the saved ones, scanning, error); `mgu-uplink status` shows them.

## 0.6.0

- iPhone: the unit pairs with the phone the way a computer does (usbmux and lockdown on the phone's usbmux interface). The first time, the phone asks "Trust This Computer?". After Trust and the passcode, the phone is paired and the pairing is kept in `/var/opt/mgu-uplink/pairing/`. Every later connection opens a lockdown session as the paired host, so the phone serves its Personal Hotspot without asking again. A phone that forgot the pairing (lockdown `InvalidHostID`) is paired again. After "Don't Trust" the phone goes back to media and is not asked again until it is plugged in again.
- iPhone: the hotspot interface is brought up as IterioDev's ipheth-tether does it: alternate setting 1 before GET_MACADDR and ENABLE_NCM, up to 10 CARRIER_CHECK polls, and CLEAR_HALT on both bulk endpoints. Frames go out with no zero-length packet. Every receive uses a 64 KiB buffer and a 1 s timeout. An NCM block entry that does not fit the transfer is skipped instead of ending the block.
- iPhone: when a phone trusts the unit and shares its hotspot but sends nothing for 20 s, it is taken again, as if it had been unplugged and plugged back in. The wait doubles with each retake in a row, up to 5 minutes; a link whose usbmux session ended waits as long before the phone is taken again. Data from the phone, or plugging it in again, starts it over at 20 s. An iPhone whose link failed while it is still plugged in goes back to media.
- Any device: the uplink always takes whatever is plugged in (USB Ethernet adapter, LTE stick, Android phone, iPhone), in the existing order when there are several. `uplink = usb|usbecm|rndis|ncm|iphone` and `usb_device` in a unit's `mgu-uplink.local.conf` are ignored and logged at start. `uplink = netdev:<ifname>` still selects an existing interface.
