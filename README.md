# Star Finder — mobile-web AR sky identifier

Point your phone at the sky; the page shows a live camera feed with a crosshair
and names whatever star, planet, the Sun or the Moon you are aiming at.

No build step, no framework, no `npm install`. It is static HTML/CSS/ES modules —
serve the directory and open it.

This is **phase 1**. The astronomy (`js/astro.js`) and the catalog
(`js/stars.json`) are deliberately dependency-free and DOM-free so that phase 2
can copy them into a React Native project untouched. Only `js/app.js` is
browser-specific.

---

## Project layout

```
index.html            permission gate + AR view markup
css/style.css         night-mode UI
js/app.js             camera, sensors, permissions, DOM, update loop  (browser-only)
js/astro.js           all positional astronomy                        (portable, no deps)
js/stars.json         920 naked-eye stars, magnitude <= 4.5           (portable)
scripts/build_catalog.py   one-off generator for stars.json — you do not need to run this
```

---

## Quick start (desktop, for a smoke test)

```bash
cd starapp
python3 -m http.server 8080
# then open http://localhost:8080
```

`http://localhost` counts as a secure context, so the camera works. Desktops have
no compass, so the app falls back to **drag-to-aim**: press *Continue without
sensors* and drag the view to sweep the sky. That is enough to confirm the
catalog, matching and card rendering work; it tells you nothing about the compass.

> Opening `index.html` as a `file://` URL will **not** work — ES modules and the
> `fetch()` of `stars.json` are blocked by CORS. It must be served over HTTP(S).

---

## Testing on a real phone

This is the part that actually matters, and the part with a sharp edge:

**`http://<lan-ip>:8080` will not work on a phone.** `getUserMedia`,
`DeviceOrientationEvent.requestPermission()` and unprefixed motion events all
require a *secure context*. Only `localhost` is exempt, and your phone's
`localhost` is not your laptop. Over plain LAN HTTP you will get a page that
loads and then refuses every permission. You need HTTPS.

### Option A — self-signed HTTPS, no extra tooling (recommended here)

You have Python and OpenSSL already; this needs nothing else. Run all of it from
the project root:

```bash
# 1. Find your LAN IP  (macOS: ipconfig getifaddr en0)
LAN=$(ip route get 1.1.1.1 | awk '{print $7; exit}'); echo "$LAN"

# 2. Make a self-signed cert that is valid for that IP
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout /tmp/key.pem -out /tmp/cert.pem \
  -subj "/CN=$LAN" -addext "subjectAltName=IP:$LAN"

# 3. Serve the project over HTTPS on port 8443
python3 -c "
import http.server, ssl
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain('/tmp/cert.pem', '/tmp/key.pem')
srv = http.server.ThreadingHTTPServer(('0.0.0.0', 8443), http.server.SimpleHTTPRequestHandler)
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
"
```

Then on the phone (same Wi-Fi) open **`https://<lan-ip>:8443`** and accept the
certificate warning — *Advanced → Proceed* on Chrome, *Show Details → visit this
website* on iOS Safari. An accepted self-signed cert still counts as a secure
context, so the permission prompts will appear.

### Option B — `local-ssl-proxy` (needs Node, which is not installed here)

```bash
python3 -m http.server 8080          # terminal 1
npx local-ssl-proxy --source 8443 --target 8080   # terminal 2
```

…then `https://<lan-ip>:8443` on the phone, same certificate warning. `npx serve .`
works just as well as the Python server behind it.

### Option C — ngrok, if you would rather not touch a cert warning

```bash
python3 -m http.server 8080
ngrok http 8080
```

Open the `https://….ngrok-free.app` URL it prints. The cert is real and trusted,
so there is no warning — worth it on iOS, where Safari is the fussiest about
self-signed certificates. The downside is that your dev server is briefly on the
public internet.

### Once it loads

Tap **Enable Motion & Compass**. That single tap requests motion/compass, camera
and location together — iOS 13+ only honours
`DeviceOrientationEvent.requestPermission()` from inside a real user gesture, so
there is no way to do it automatically on page load. Each permission gets its own
line with a pass/fail reason; if one is denied you can still continue in a
degraded mode.

Then hold the phone up like a window and sweep the sky. The top-left readout
shows live azimuth/altitude for debugging.

---

## Browser differences

| | iOS Safari | Chrome / Android |
|---|---|---|
| Permission prompt | `DeviceOrientationEvent.requestPermission()` required, from a tap | not required |
| Compass heading | `event.webkitCompassHeading` — **iOS Safari only**, referenced to *true* north | not available; the app uses `deviceorientationabsolute`, referenced to *magnetic* north |
| Plain `deviceorientation` `alpha` | relative to an arbitrary reference — useless as a compass on its own | ditto; only the `…absolute` event is world-referenced |

The app detects which of these it got and says so in the `SRC` line of the
readout. If it can only get relative orientation (some desktop browsers, some
Android browsers, Firefox), it shows a warning rather than silently pointing at
the wrong star.

**Magnetic vs true north** is not corrected — that would need a World Magnetic
Model. Depending on where you are this is a constant offset of anywhere from ~0°
to ~20°. Use the **`offset −/+`** control above the card to dial it out: aim at
something you can identify (the Moon is the easy one) and nudge until the card
agrees. The same control absorbs any constant heading bias, whatever its source.

---

## Regenerating the star catalog

`js/stars.json` is checked in; you only need this if you want a different
magnitude limit.

```bash
python3 scripts/build_catalog.py                # default: magnitude <= 4.5
python3 scripts/build_catalog.py --max-mag 3.5  # ~290 brighter stars
```

It downloads the [HYG Database](https://github.com/astronexus/HYG-Database)
(v3.8, ~13 MB gzipped, ~119k rows), keeps stars brighter than the cutoff, drops
the fainter components of multiple stars, and writes
`{name, ra, dec, mag, con, dist_ly}` with RA in **hours** and Dec in **degrees**,
J2000. Names prefer the proper name, then the Bayer/Flamsteed designation
(rendered with real Greek letters), then HR/HD/HIP.

At the default cutoff that is **920 stars, 79 KB**.

---

## Accuracy and how it was checked

`js/astro.js` was cross-checked against
[astronomy-engine](https://github.com/cosinekitty/astronomy), an independent
high-precision implementation, over six dates (2024–2030) and six observers
spanning both hemispheres and the Arctic:

| | worst disagreement |
|---|---|
| Stars (216 alt/az comparisons) | **9.6 arcsec** |
| Sun | 0.5 arcmin |
| Moon (incl. diurnal parallax) | 1.4 arcmin |
| Mercury / Venus / Mars | < 0.9 arcmin |
| Jupiter | 2.5 arcmin |
| Saturn | 4.9 arcmin |

The device-orientation maths was verified separately: the closed-form camera
vector matches an explicitly multiplied `Rz(α)·Rx(β)·Ry(γ)` to 2e-16 over 780
poses, and hand-derived poses (phone flat → camera at the ground; upright
portrait → horizon; `α=90` → west; and the landscape cases) all come out right.

All of this is far inside the ~5° matching tolerance. **The limiting factor is
your phone's magnetometer**, which is good to a few degrees at best and much
worse near metal, speakers or a car.

Sources: Meeus, *Astronomical Algorithms* (2nd ed.) for sidereal time,
precession and the lunar series; Standish (JPL) for the planetary elements.

---

## What still needs verifying on real hardware

Everything above was checked headlessly. These cannot be, and are the first
things to sanity-check outdoors:

1. **Compass referencing on iOS.** The app uses the standard
   `alpha = 360 − webkitCompassHeading` substitution. It is the approach in
   common use, but Core Location's heading reference is defined for a *flat*
   device and this app holds the phone *upright*, so a constant bias is
   possible. Aim at the Moon and check the card agrees; correct any constant
   error with the `offset` control.
2. **Whether azimuth tracks smoothly through landscape.** The pointing maths is
   screen-orientation independent by design (see the long comment on
   `cameraLookVector`) — confirm that rotating the phone does not swing the
   heading.
3. **Camera alignment.** The crosshair assumes the rear camera's optical axis is
   the device −z axis. On phones with an offset or ultra-wide lens the match may
   sit a degree or two off centre.
4. **Magnetometer quality.** Wave the phone in a figure-of-eight to force a
   recalibration if headings look erratic.
5. **Sensor rate and battery** over a long session.
test edit Thu Sep 10 14:45:42 IST 2026
