/*
 * app.js -- browser glue for the AR star finder.
 *
 * This is the deliberately NON-portable half of the project: camera,
 * DeviceOrientationEvent, Geolocation, permission prompts and DOM. All of the
 * astronomy lives in astro.js, which is plain dependency-free JS and moves to
 * React Native untouched.
 */

import {
  solarSystemBodies,
  observeBody,
  precessCatalog,
  findNearestObject,
  localSiderealTime,
  compassPoint,
  norm360,
} from "./astro.js";

/* ------------------------------------------------------------------ */
/* tunables                                                            */
/* ------------------------------------------------------------------ */

const MATCH_TOLERANCE_DEG = 5;    // how close to the crosshair counts as a hit
const UPDATE_HZ = 8;              // sensors are noisy; 60fps buys nothing
const SMOOTHING = 0.25;           // 0 = frozen, 1 = raw/jittery
const CATALOG_REPRECESS_MS = 10 * 60 * 1000;
const ORIENTATION_TIMEOUT_MS = 2500;
const CAMERA_TIMEOUT_MS = 10000;
const STALE_SENSOR_MS = 3000;

/* ------------------------------------------------------------------ */
/* constellation abbreviation -> full name (display only)              */
/* ------------------------------------------------------------------ */

const CONSTELLATIONS = {
  And: "Andromeda", Ant: "Antlia", Aps: "Apus", Aqr: "Aquarius", Aql: "Aquila",
  Ara: "Ara", Ari: "Aries", Aur: "Auriga", Boo: "Boötes", Cae: "Caelum",
  Cam: "Camelopardalis", Cnc: "Cancer", CVn: "Canes Venatici", CMa: "Canis Major",
  CMi: "Canis Minor", Cap: "Capricornus", Car: "Carina", Cas: "Cassiopeia",
  Cen: "Centaurus", Cep: "Cepheus", Cet: "Cetus", Cha: "Chamaeleon",
  Cir: "Circinus", Col: "Columba", Com: "Coma Berenices", CrA: "Corona Australis",
  CrB: "Corona Borealis", Crv: "Corvus", Crt: "Crater", Cru: "Crux", Cyg: "Cygnus",
  Del: "Delphinus", Dor: "Dorado", Dra: "Draco", Equ: "Equuleus", Eri: "Eridanus",
  For: "Fornax", Gem: "Gemini", Gru: "Grus", Her: "Hercules", Hor: "Horologium",
  Hya: "Hydra", Hyi: "Hydrus", Ind: "Indus", Lac: "Lacerta", Leo: "Leo",
  LMi: "Leo Minor", Lep: "Lepus", Lib: "Libra", Lup: "Lupus", Lyn: "Lynx",
  Lyr: "Lyra", Men: "Mensa", Mic: "Microscopium", Mon: "Monoceros", Mus: "Musca",
  Nor: "Norma", Oct: "Octans", Oph: "Ophiuchus", Ori: "Orion", Pav: "Pavo",
  Peg: "Pegasus", Per: "Perseus", Phe: "Phoenix", Pic: "Pictor", Psc: "Pisces",
  PsA: "Piscis Austrinus", Pup: "Puppis", Pyx: "Pyxis", Ret: "Reticulum",
  Sge: "Sagitta", Sgr: "Sagittarius", Sco: "Scorpius", Scl: "Sculptor",
  Sct: "Scutum", Ser: "Serpens", Sex: "Sextans", Tau: "Taurus", Tel: "Telescopium",
  Tri: "Triangulum", TrA: "Triangulum Australe", Tuc: "Tucana", UMa: "Ursa Major",
  UMi: "Ursa Minor", Vel: "Vela", Vir: "Virgo", Vol: "Volans", Vul: "Vulpecula",
};

/* ------------------------------------------------------------------ */
/* state                                                               */
/* ------------------------------------------------------------------ */

const state = {
  stars: null,          // raw J2000 catalog
  starsOfDate: null,    // precessed copy actually used for matching
  precessedAt: 0,

  observer: null,       // {lat, lon, accuracy, approximate}
  orientation: null,    // {alpha, beta, gamma, compassHeading, absolute, source}

  look: null,           // smoothed pointing unit vector in (E, N, U)
  headingOffset: 0,     // manual magnetic-declination nudge, degrees

  stream: null,
  lastOrientationAt: 0,
  manualPointing: null, // desktop drag fallback
};

const el = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ */
/* orientation -> pointing direction                                   */
/* ------------------------------------------------------------------ */

const DEG = Math.PI / 180;

/**
 * Convert DeviceOrientationEvent angles into the direction the REAR CAMERA is
 * pointing, as a unit vector in the world frame (x = east, y = north, z = up).
 *
 * The W3C rotation matrix R = Rz(alpha)·Rx(beta)·Ry(gamma) maps device-frame
 * vectors into that world frame. The device frame is x = right of the screen,
 * y = top of the screen, z = out of the screen towards the user's face, so the
 * rear camera looks along device -z, i.e. the negated third column of R:
 *
 *   E = -(cosA·sinG + cosG·sinA·sinB)
 *   N = -(sinA·sinG - cosA·cosG·sinB)
 *   U = -( cosB·cosG )
 *
 * Two checks that catch the classic "tilt vs roll" mix-up:
 *   - Phone flat on its back (a=b=g=0): result is (0, 0, -1) -- the rear camera
 *     is aimed at the table. Correct.
 *   - Phone upright in portrait, top of the phone up, looking through it like a
 *     window towards the north (a=0, b=90, g=0): result is (0, 1, 0) -- due
 *     north, on the horizon. Correct.
 * Note that it is BETA that carries "how far up the sky am I aimed" in this
 * held-upright pose, while GAMMA is the roll about the viewing axis. Reading
 * altitude straight off gamma (or off beta without the full matrix) is the bug
 * this function exists to avoid.
 *
 * SCREEN ORIENTATION: alpha/beta/gamma are defined against the device's
 * physical axes and do NOT rotate when the screen flips to landscape, and the
 * rear camera is bolted to those same physical axes. So the camera direction
 * above needs no screen.orientation.angle compensation -- applying one here
 * would actively introduce an error in landscape. Screen orientation is
 * genuinely needed only to map the world onto SCREEN space, which is what
 * screenRollDegrees() below does for the level readout.
 */
export function cameraLookVector(alpha, beta, gamma) {
  const a = alpha * DEG, b = beta * DEG, g = gamma * DEG;
  const cA = Math.cos(a), sA = Math.sin(a);
  const cB = Math.cos(b), sB = Math.sin(b);
  const cG = Math.cos(g), sG = Math.sin(g);

  return {
    e: -(cA * sG + cG * sA * sB),
    n: -(sA * sG - cA * cG * sB),
    u: -(cB * cG),
  };
}

/** Unit vector -> {alt, az} in degrees, az from true north increasing east. */
function vectorToAltAz(v) {
  const len = Math.hypot(v.e, v.n, v.u) || 1;
  return {
    alt: Math.asin(Math.max(-1, Math.min(1, v.u / len))) / DEG,
    az: norm360(Math.atan2(v.e, v.n) / DEG),
  };
}

/** Current screen rotation in degrees, with the legacy fallback. */
function screenAngle() {
  if (screen.orientation && typeof screen.orientation.angle === "number") {
    return screen.orientation.angle;
  }
  return typeof window.orientation === "number" ? window.orientation : 0;
}

/**
 * How far the horizon is tilted in SCREEN space, in degrees.
 *
 * This is the one place screen.orientation.angle legitimately belongs: the
 * screen's "up" direction in device coordinates is (-sin t, cos t, 0) for a
 * screen angle t, and we compare that (rotated into the world) against true
 * world up. Used for the level indicator only, never for the pointing maths.
 */
function screenRollDegrees(alpha, beta, gamma) {
  const a = alpha * DEG, b = beta * DEG, g = gamma * DEG, t = screenAngle() * DEG;
  const cA = Math.cos(a), sA = Math.sin(a);
  const cB = Math.cos(b), sB = Math.sin(b);
  const cG = Math.cos(g), sG = Math.sin(g);

  // columns of R = Rz(a)Rx(b)Ry(g)
  const col1 = [cA * cG - sA * sB * sG, cG * sA + cA * sB * sG, -cB * sG];
  const col2 = [-cB * sA, cA * cB, sB];
  const col3 = [cA * sG + cG * sA * sB, sA * sG - cA * cG * sB, cB * cG];

  const sx = -Math.sin(t), sy = Math.cos(t);
  // screen-up expressed in world coordinates
  const up = [
    col1[0] * sx + col2[0] * sy,
    col1[1] * sx + col2[1] * sy,
    col1[2] * sx + col2[2] * sy,
  ];
  // screen-right expressed in world coordinates
  const right = [
    col1[0] * sy - col2[0] * sx,
    col1[1] * sy - col2[1] * sx,
    col1[2] * sy - col2[2] * sx,
  ];
  // world up projected onto the screen plane (the plane normal to col3)
  return Math.atan2(right[2], up[2]) / DEG;
}

/**
 * World-referenced alpha.
 *
 * iOS Safari's `alpha` is measured from an arbitrary reference set when the
 * page loaded, and Apple exposes the real thing separately as
 * webkitCompassHeading (degrees clockwise from north). Chrome on Android
 * instead fires `deviceorientationabsolute`, whose alpha is already world
 * referenced (to MAGNETIC north). Anything else is relative and effectively
 * useless as a compass, which we surface to the user rather than silently
 * pointing at the wrong star.
 */
function worldAlpha(o) {
  if (o.compassHeading !== null && o.compassHeading !== undefined) {
    return norm360(360 - o.compassHeading);
  }
  return norm360(o.alpha);
}

/* ------------------------------------------------------------------ */
/* permission gate                                                     */
/* ------------------------------------------------------------------ */

function setStatus(key, stateName, detail) {
  const li = document.querySelector(`#status-list li[data-key="${key}"]`);
  if (!li) return;
  li.dataset.state = stateName;
  li.querySelector(".detail").textContent = detail;
}

function isSecure() {
  return window.isSecureContext === true;
}

async function loadCatalog() {
  setStatus("catalog", "pending", "loading…");
  try {
    const url = new URL("./stars.json", import.meta.url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const stars = await res.json();
    if (!Array.isArray(stars) || stars.length === 0) throw new Error("empty catalog");
    state.stars = stars;
    setStatus("catalog", "ok", `${stars.length} stars`);
    return true;
  } catch (e) {
    setStatus("catalog", "fail",
      `failed (${e.message}) — are you serving over http, not file://?`);
    return false;
  }
}

async function requestCamera() {
  setStatus("camera", "pending", "requesting…");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus("camera", "fail",
      isSecure() ? "getUserMedia unavailable" : "needs HTTPS or localhost");
    return false;
  }
  try {
    // getUserMedia can hang indefinitely if the camera is held by another app,
    // so cap it rather than dead-ending the whole start-up flow.
    const pending = navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timed out — camera busy?")), CAMERA_TIMEOUT_MS));

    state.stream = await Promise.race([pending, timeout]).catch((err) => {
      // If the real request lands late, make sure we don't leak an open camera.
      pending.then((s) => s.getTracks().forEach((t) => t.stop()), () => {});
      throw err;
    });

    const video = el("video");
    video.srcObject = state.stream;
    await video.play().catch(() => {});
    const track = state.stream.getVideoTracks()[0];
    setStatus("camera", "ok", track ? (track.label || "active") : "active");
    return true;
  } catch (e) {
    const msg = e && e.name === "NotAllowedError" ? "permission denied"
      : e && e.name === "NotFoundError" ? "no camera found"
      : (e && e.message) || "failed";
    setStatus("camera", "fail", msg);
    return false;
  }
}

function requestLocation() {
  setStatus("location", "pending", "requesting…");
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      setStatus("location", "fail", "Geolocation API unavailable");
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };

    navigator.geolocation.watchPosition(
      (pos) => {
        state.observer = {
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          approximate: false,
        };
        setStatus("location", "ok",
          `${pos.coords.latitude.toFixed(3)}, ${pos.coords.longitude.toFixed(3)} ` +
          `(±${Math.round(pos.coords.accuracy)} m)`);
        done(true);
      },
      (err) => {
        // Fall back to a longitude implied by the timezone. Longitude is what
        // sidereal time needs most, so east/west matching stays roughly right;
        // latitude is a guess and altitudes will be wrong until the user
        // grants location.
        const lon = -new Date().getTimezoneOffset() / 4;
        state.observer = { lat: 0, lon, accuracy: null, approximate: true };
        const msg = err.code === err.PERMISSION_DENIED ? "permission denied"
          : err.code === err.POSITION_UNAVAILABLE ? "position unavailable"
          : "timed out";
        setStatus("location", "fail", `${msg} — using timezone longitude only`);
        done(false);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
    );
  });
}

async function requestOrientation() {
  setStatus("orientation", "pending", "requesting…");

  if (typeof DeviceOrientationEvent === "undefined") {
    setStatus("orientation", "fail",
      "DeviceOrientationEvent unavailable (desktop browser?)");
    return false;
  }

  // iOS 13+ gate. Must run inside the user gesture that got us here.
  if (typeof DeviceOrientationEvent.requestPermission === "function") {
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== "granted") {
        setStatus("orientation", "fail", `permission ${res}`);
        return false;
      }
    } catch (e) {
      setStatus("orientation", "fail",
        `requestPermission failed (${(e && e.message) || e}) — needs HTTPS + a tap`);
      return false;
    }
  }
  if (typeof DeviceMotionEvent !== "undefined" &&
      typeof DeviceMotionEvent.requestPermission === "function") {
    try { await DeviceMotionEvent.requestPermission(); } catch { /* optional */ }
  }

  attachOrientationListeners();

  // Sensors can be permitted but silent (no magnetometer, or a desktop with a
  // dev-tools sensor emulator turned off). Give them a moment to prove they work.
  const gotData = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ORIENTATION_TIMEOUT_MS);
    const check = setInterval(() => {
      if (state.orientation) { clearTimeout(t); clearInterval(check); resolve(true); }
    }, 100);
    setTimeout(() => clearInterval(check), ORIENTATION_TIMEOUT_MS + 50);
  });

  if (!gotData) {
    setStatus("orientation", "fail", "no sensor data received");
    return false;
  }
  const o = state.orientation;
  if (o.uncalibrated) {
    setStatus("orientation", "warn",
      "compass not calibrated — wave the phone in a figure of eight");
  } else if (o.compassHeading !== null && o.compassHeading !== undefined) {
    setStatus("orientation", "ok", "iOS compass heading (true north)");
  } else if (o.absolute) {
    setStatus("orientation", "ok", "absolute orientation (magnetic north)");
  } else {
    setStatus("orientation", "warn",
      "relative orientation only — heading is not compass-referenced");
  }
  return true;
}

function attachOrientationListeners() {
  let sawAbsolute = false;

  const handle = (e, absoluteEvent) => {
    if (e.alpha === null || e.alpha === undefined) return;
    if (sawAbsolute && !absoluteEvent && e.webkitCompassHeading === undefined) {
      return; // an absolute source is already feeding us; ignore the relative one
    }
    // iOS reports webkitCompassHeading = -1 (and webkitCompassAccuracy < 0)
    // when the magnetometer has not been calibrated, which would otherwise
    // read as a perfectly valid "1 degree west of north".
    const rawHeading = e.webkitCompassHeading;
    const heading = typeof rawHeading === "number" &&
                    !Number.isNaN(rawHeading) && rawHeading >= 0
      ? rawHeading
      : null;
    const uncalibrated = typeof e.webkitCompassAccuracy === "number" &&
                         e.webkitCompassAccuracy < 0;
    const absolute = absoluteEvent || e.absolute === true || heading !== null;
    if (absolute) sawAbsolute = true;

    state.orientation = {
      alpha: e.alpha,
      beta: e.beta ?? 0,
      gamma: e.gamma ?? 0,
      compassHeading: uncalibrated ? null : heading,
      accuracy: typeof e.webkitCompassAccuracy === "number"
        ? e.webkitCompassAccuracy : null,
      uncalibrated,
      absolute,
      source: heading !== null ? "webkitCompassHeading (iOS, true north)"
        : absoluteEvent ? "deviceorientationabsolute (magnetic north)"
        : e.absolute === true ? "deviceorientation absolute=true"
        : "deviceorientation (relative — uncalibrated)",
    };
    state.lastOrientationAt = performance.now();
  };

  // Chrome/Android exposes world-referenced angles only on this event.
  window.addEventListener("deviceorientationabsolute",
    (e) => handle(e, true), true);
  window.addEventListener("deviceorientation",
    (e) => handle(e, false), true);
}

/* ------------------------------------------------------------------ */
/* desktop fallback: drag to aim (dev convenience, not for phones)     */
/* ------------------------------------------------------------------ */

function enableManualPointing() {
  state.manualPointing = { alt: 20, az: 0 };
  const ar = el("ar");
  let dragging = false, lastX = 0, lastY = 0;

  const down = (x, y) => { dragging = true; lastX = x; lastY = y; };
  const move = (x, y) => {
    if (!dragging) return;
    const p = state.manualPointing;
    p.az = norm360(p.az + (x - lastX) * 0.25);
    p.alt = Math.max(-90, Math.min(90, p.alt - (y - lastY) * 0.25));
    lastX = x; lastY = y;
  };
  const up = () => { dragging = false; };

  ar.addEventListener("mousedown", (e) => down(e.clientX, e.clientY));
  window.addEventListener("mousemove", (e) => move(e.clientX, e.clientY));
  window.addEventListener("mouseup", up);
  ar.addEventListener("touchstart", (e) => down(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  window.addEventListener("touchmove", (e) => move(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  window.addEventListener("touchend", up);
}

/* ------------------------------------------------------------------ */
/* main loop                                                           */
/* ------------------------------------------------------------------ */

function currentPointing() {
  const o = state.orientation;
  if (o) {
    const raw = cameraLookVector(worldAlpha(o), o.beta, o.gamma);
    // Low-pass the direction vector rather than the individual Euler angles:
    // angles wrap at 0/360 and blend catastrophically near the poles, vectors
    // do not.
    if (!state.look) {
      state.look = raw;
    } else {
      state.look = {
        e: state.look.e + (raw.e - state.look.e) * SMOOTHING,
        n: state.look.n + (raw.n - state.look.n) * SMOOTHING,
        u: state.look.u + (raw.u - state.look.u) * SMOOTHING,
      };
    }
    const p = vectorToAltAz(state.look);
    return { alt: p.alt, az: norm360(p.az + state.headingOffset), manual: false };
  }
  if (state.manualPointing) {
    return { ...state.manualPointing, manual: true };
  }
  return null;
}

function ensureCatalogEpoch(now) {
  if (!state.stars) return;
  if (!state.starsOfDate || now.getTime() - state.precessedAt > CATALOG_REPRECESS_MS) {
    state.starsOfDate = precessCatalog(state.stars, now);
    state.precessedAt = now.getTime();
  }
}

function tick() {
  const now = new Date();
  const pointing = currentPointing();
  const obs = state.observer;

  updateHud(pointing, obs, now);

  if (!pointing || !obs || !state.stars) {
    showNoMatch(!pointing ? "Waiting for compass data"
      : !obs ? "Waiting for location"
      : "Loading catalog");
    return;
  }

  ensureCatalogEpoch(now);

  const match = findNearestObject(pointing, state.starsOfDate, now, obs, {
    toleranceDeg: MATCH_TOLERANCE_DEG,
    starsAreOfDate: true,
  });

  if (match) showMatch(match);
  else showNoMatch("No object within view");
}

let lastTick = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  if (ts - lastTick < 1000 / UPDATE_HZ) return;
  lastTick = ts;
  try {
    tick();
  } catch (e) {
    console.error("tick failed", e);
  }
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function updateHud(pointing, obs, now) {
  el("hud-az").textContent = pointing
    ? `${pointing.az.toFixed(1)}° ${compassPoint(pointing.az)}`
    : "—";
  el("hud-alt").textContent = pointing ? `${pointing.alt.toFixed(1)}°` : "—";
  el("hud-pos").textContent = obs
    ? `${obs.lat.toFixed(3)}, ${obs.lon.toFixed(3)}${obs.approximate ? " ~" : ""}`
    : "—";
  el("hud-lst").textContent = obs
    ? `${(localSiderealTime(now, obs.lon) / 15).toFixed(3)} h`
    : "—";

  const o = state.orientation;
  el("hud-src").textContent = pointing && pointing.manual
    ? "drag to aim (no sensors)"
    : o
      ? `${o.source} · roll ${screenRollDegrees(worldAlpha(o), o.beta, o.gamma).toFixed(0)}° · scr ${screenAngle()}°`
      : "—";

  const warn = el("warn");
  const notes = [];
  if (o && !o.absolute) notes.push("Compass is not north-referenced on this browser; heading is relative.");
  if (o && o.uncalibrated) notes.push("Compass needs calibrating — wave the phone in a figure of eight.");
  if (o && state.lastOrientationAt &&
      performance.now() - state.lastOrientationAt > STALE_SENSOR_MS) {
    notes.push("Compass data has stopped updating.");
  }
  if (obs && obs.approximate) notes.push("Location unavailable — using an approximate longitude from your timezone.");
  if (pointing && Math.abs(pointing.alt) > 85) notes.push("Near zenith: azimuth is unstable here.");
  if (notes.length) {
    warn.textContent = notes.join(" ");
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }
}

function showNoMatch(message) {
  el("card-body").hidden = true;
  el("card-empty").hidden = false;
  el("card-empty").textContent = message;
}

function formatDistance(m) {
  if (m.kind === "star") {
    return m.dist_ly ? `${formatNumber(m.dist_ly)} ly` : "unknown";
  }
  if (m.kind === "moon") return `${formatNumber(Math.round(m.distKm))} km`;
  if (m.distAu != null) return `${m.distAu.toFixed(3)} AU`;
  return "—";
}

function formatNumber(n) {
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function showMatch(m) {
  el("card-empty").hidden = true;
  el("card-body").hidden = false;

  el("obj-name").textContent = m.name;
  el("obj-kind").textContent = m.kind;

  let sub = "";
  if (m.kind === "star") {
    sub = m.con ? (CONSTELLATIONS[m.con] || m.con) + ` (${m.con})` : "—";
  } else if (m.kind === "moon") {
    sub = `${Math.round((m.phase ?? 0) * 100)}% illuminated`;
  } else if (m.kind === "planet") {
    sub = `Planet · ${Math.round((m.phase ?? 0) * 100)}% illuminated`;
  } else {
    sub = "The Sun";
  }
  el("obj-con").textContent = sub;

  el("obj-mag").textContent = Number.isFinite(m.mag) ? m.mag.toFixed(2) : "—";
  el("obj-alt").textContent = `${m.alt.toFixed(1)}°`;
  el("obj-az").textContent = `${m.az.toFixed(1)}° ${compassPoint(m.az)}`;
  el("obj-dist").textContent = formatDistance(m);
  el("obj-sep").textContent = `${m.sep.toFixed(1)}°`;
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

function startAR({ hasCamera, hasOrientation }) {
  el("gate").hidden = true;
  el("ar").hidden = false;
  el("nocam").hidden = hasCamera;
  if (!hasOrientation) enableManualPointing();
  requestAnimationFrame(frame);
}

function boot() {
  if (!isSecure()) el("insecure").hidden = false;

  // The catalog needs no permission, so start it immediately.
  const catalogReady = loadCatalog();

  const enable = el("enable");
  enable.addEventListener("click", async () => {
    enable.disabled = true;
    enable.textContent = "Requesting…";

    // Orientation FIRST: iOS only honours requestPermission() while the user
    // gesture is still "active", and awaiting getUserMedia beforehand can
    // consume it.
    const hasOrientation = await requestOrientation();
    const hasCamera = await requestCamera();
    requestLocation();               // watchPosition; don't block the UI on a fix
    await catalogReady;

    if (!state.stars) {
      enable.disabled = false;
      enable.textContent = "Retry";
      el("continue").hidden = false;
      el("continue").onclick = () => startAR({ hasCamera, hasOrientation });
      return;
    }

    if (!hasOrientation || !hasCamera) {
      // Let the user proceed in a degraded mode instead of dead-ending.
      enable.hidden = true;
      const cont = el("continue");
      cont.hidden = false;
      cont.textContent = hasOrientation ? "Continue without camera"
                                        : "Continue without sensors (drag to aim)";
      cont.onclick = () => startAR({ hasCamera, hasOrientation });
      return;
    }

    startAR({ hasCamera, hasOrientation });
  });

  // magnetic declination nudge
  const applyOffset = (d) => {
    state.headingOffset = norm360(state.headingOffset + d);
    const shown = state.headingOffset > 180 ? state.headingOffset - 360 : state.headingOffset;
    el("dec-value").textContent = `offset ${shown > 0 ? "+" : ""}${shown.toFixed(0)}°`;
  };
  el("dec-plus").addEventListener("click", () => applyOffset(1));
  el("dec-minus").addEventListener("click", () => applyOffset(-1));

  // Keep the video sized correctly across rotations.
  window.addEventListener("orientationchange", () => {
    setTimeout(() => window.scrollTo(0, 0), 200);
  });
}

boot();

// Debug handle: lets the headless smoke tests drive a single update without a
// live requestAnimationFrame, and is handy from a remote-inspector console.
window.__starfinder = {
  state, tick, cameraLookVector, vectorToAltAz, currentPointing,
  solarSystemBodies, observeBody,
};
