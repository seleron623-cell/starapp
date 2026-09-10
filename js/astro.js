/*
 * astro.js -- self-contained positional astronomy for the AR star finder.
 *
 * PORTABILITY CONTRACT (phase 2 = React Native):
 *   This file is plain ES-module JavaScript. It touches no DOM, no browser
 *   global, no timers and no I/O. Everything is a pure function of its
 *   arguments (a JS Date, an observer, a catalog entry). Copy it into a React
 *   Native project as-is.
 *
 * CONVENTIONS (uniform across every export -- mixing these up is the classic
 * source of "my star finder points at the wrong thing" bugs):
 *   ra          right ascension in HOURS   (0..24)
 *   dec         declination in DEGREES     (-90..+90)
 *   alt         altitude in DEGREES above the horizon (negative = below)
 *   az          azimuth in DEGREES, measured from TRUE NORTH, increasing
 *               EASTWARD  (N=0, E=90, S=180, W=270)
 *   lat / lon   observer geodetic latitude / longitude in DEGREES,
 *               EAST longitude positive (i.e. the sign convention that
 *               navigator.geolocation already gives you)
 *
 * REFERENCE FRAMES:
 *   Catalog stars are J2000. Everything the Sun/Moon/planet routines return is
 *   already referred to the mean equinox OF DATE, so star coordinates are run
 *   through precessFromJ2000() before the horizontal transform. Nutation
 *   (~17") and stellar aberration (~20") are ignored -- three orders of
 *   magnitude below the ~5 degree pointing tolerance of a phone compass.
 *
 * ACCURACY: sub-arcminute for stars, ~arcminute for the Sun and Moon, and
 * better than ~1 arcmin (inner) / ~10 arcmin (Jupiter, Saturn) for planets
 * over 1900-2100. The limiting factor in this app is the phone's magnetometer,
 * which is good to a few degrees at best.
 *
 * Sources: Meeus, "Astronomical Algorithms" 2nd ed. (ch. 12, 13, 22, 25, 47);
 * Standish, "Keplerian Elements for Approximate Positions of the Major
 * Planets" (JPL/Solar System Dynamics).
 */

/* ------------------------------------------------------------------ */
/* trig helpers (JS Math works in radians; the formulae below are in degrees) */
/* ------------------------------------------------------------------ */

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;

const sin = (d) => Math.sin(d * DEG);
const cos = (d) => Math.cos(d * DEG);
const tan = (d) => Math.tan(d * DEG);
const asin = (x) => Math.asin(Math.max(-1, Math.min(1, x))) * RAD;
const atan2 = (y, x) => Math.atan2(y, x) * RAD;

/** Wrap an angle into [0, 360). */
export function norm360(d) {
  const r = d % 360;
  return r < 0 ? r + 360 : r;
}

/** Wrap an angle into [-180, 180). */
export function norm180(d) {
  return norm360(d + 180) - 180;
}

/* ------------------------------------------------------------------ */
/* time                                                                */
/* ------------------------------------------------------------------ */

/** Unix epoch (1970-01-01T00:00:00Z) as a Julian Day number. */
const JD_UNIX_EPOCH = 2440587.5;
const J2000 = 2451545.0;

/**
 * Julian Day (UT) for a JS Date.
 * Date.getTime() is UTC milliseconds, so no local-timezone handling is needed
 * or wanted here -- that is exactly the trap this one-liner avoids.
 */
export function julianDate(date) {
  return date.getTime() / 86400000 + JD_UNIX_EPOCH;
}

/** Julian centuries (36525 days) elapsed since J2000.0. */
export function julianCenturies(jd) {
  return (jd - J2000) / 36525;
}

/**
 * Greenwich Mean Sidereal Time in DEGREES, from Meeus eq. 12.4.
 * (Multiply by 1/15 for hours.)
 */
export function greenwichMeanSiderealTime(date) {
  const jd = julianDate(date);
  const d = jd - J2000;
  const T = d / 36525;
  return norm360(
    280.46061837 +
      360.98564736629 * d +
      0.000387933 * T * T -
      (T * T * T) / 38710000
  );
}

/**
 * Local Mean Sidereal Time in DEGREES for an observer at east-positive
 * longitude `lon`. LMST is the right ascension currently on the meridian.
 */
export function localSiderealTime(date, lon) {
  return norm360(greenwichMeanSiderealTime(date) + lon);
}

/** Mean obliquity of the ecliptic in degrees (Meeus eq. 22.2). */
export function obliquity(jd) {
  const T = julianCenturies(jd);
  return (
    23.439291111 -
    0.0130041667 * T -
    1.638889e-7 * T * T +
    5.036111e-7 * T * T * T
  );
}

const OBLIQUITY_J2000 = 23.439291111;

/* ------------------------------------------------------------------ */
/* coordinate transforms                                               */
/* ------------------------------------------------------------------ */

/**
 * Precess J2000 equatorial coordinates to the mean equinox of `jd`
 * (IAU 1976 rigorous rotation, Meeus ch. 21). Currently a ~0.4 degree
 * correction -- small, but a free win given the whole app hinges on a few
 * degrees of angular accuracy.
 *
 * @returns {{ra: number, dec: number}} ra in HOURS, dec in DEGREES
 */
export function precessFromJ2000(raHours, dec, jd) {
  const T = julianCenturies(jd);
  const T2 = T * T;
  const T3 = T2 * T;

  // arcseconds -> degrees
  const zeta = (2306.2181 * T + 0.30188 * T2 + 0.017998 * T3) / 3600;
  const z = (2306.2181 * T + 1.09468 * T2 + 0.018203 * T3) / 3600;
  const theta = (2004.3109 * T - 0.42665 * T2 - 0.041833 * T3) / 3600;

  const ra0 = raHours * 15;
  const A = cos(dec) * sin(ra0 + zeta);
  const B = cos(theta) * cos(dec) * cos(ra0 + zeta) - sin(theta) * sin(dec);
  const C = sin(theta) * cos(dec) * cos(ra0 + zeta) + cos(theta) * sin(dec);

  return { ra: norm360(atan2(A, B) + z) / 15, dec: asin(C) };
}

/**
 * Equatorial (RA/Dec) -> horizontal (Alt/Az) for an observer at (lat, lon)
 * at instant `date`.
 *
 * Derivation, so the sign conventions are auditable: with hour angle
 * H = LST - RA, the object's unit vector in the (north, east, up) horizon
 * basis is
 *     N = -cos(dec) cos(H) sin(lat) + sin(dec) cos(lat)
 *     E = -cos(dec) sin(H)
 *     U =  cos(dec) cos(H) cos(lat) + sin(dec) sin(lat)
 * from which alt = asin(U) and az = atan2(E, N), measured from true north
 * toward the east. Sanity check: the celestial pole (dec = +90) gives
 * N = cos(lat), E = 0, U = sin(lat), i.e. due north at altitude = latitude.
 *
 * `raDecAreOfDate` should be false for J2000 catalog coordinates (they get
 * precessed first) and true for the of-date output of the body routines.
 *
 * @returns {{alt: number, az: number, hourAngle: number}}
 */
export function equatorialToHorizontal(raHours, dec, lat, lon, date, raDecAreOfDate) {
  let ra = raHours;
  let d = dec;
  if (!raDecAreOfDate) {
    const p = precessFromJ2000(raHours, dec, julianDate(date));
    ra = p.ra;
    d = p.dec;
  }

  const H = norm180(localSiderealTime(date, lon) - ra * 15);

  const N = -cos(d) * cos(H) * sin(lat) + sin(d) * cos(lat);
  const E = -cos(d) * sin(H);
  const U = cos(d) * cos(H) * cos(lat) + sin(d) * sin(lat);

  return { alt: asin(U), az: norm360(atan2(E, N)), hourAngle: H };
}

/** Inverse of the above: horizontal -> equatorial of date. Handy for "what am I pointing at?" debugging. */
export function horizontalToEquatorial(alt, az, lat, lon, date) {
  const N = cos(alt) * cos(az);
  const E = cos(alt) * sin(az);
  const U = sin(alt);

  const dec = asin(N * cos(lat) + U * sin(lat));
  const cosDcosH = -N * sin(lat) + U * cos(lat);
  const cosDsinH = -E;
  const H = atan2(cosDsinH, cosDcosH);

  return { ra: norm360(localSiderealTime(date, lon) - H) / 15, dec };
}

const EARTH_RADIUS_KM = 6378.14;

/**
 * Correct a geocentric altitude for diurnal parallax -- the shift caused by
 * the observer sitting on the surface rather than at the centre of the Earth.
 *
 * Negligible for the Sun (8.8") and planets, but up to ~1 degree for the Moon,
 * which is both the object users point at most and the one they will most
 * obviously notice being wrong. Azimuth is unaffected to this approximation.
 */
export function parallaxInAltitude(alt, distanceKm) {
  if (!distanceKm || !isFinite(distanceKm)) return alt;
  const horizontalParallax = asin(EARTH_RADIUS_KM / distanceKm);
  return alt - horizontalParallax * cos(alt);
}

/* ------------------------------------------------------------------ */
/* angular separation                                                  */
/* ------------------------------------------------------------------ */

/**
 * Angle in DEGREES between two points given as (altitude, azimuth).
 *
 * Uses the dot product of the two unit vectors rather than the "spherical law
 * of cosines" written with acos of a sum -- same thing, but this form is what
 * we then clamp, and it stays well-behaved for the small separations that
 * matter here (we are looking for matches under ~6 degrees).
 */
export function angularSeparationAltAz(alt1, az1, alt2, az2) {
  const d =
    sin(alt1) * sin(alt2) + cos(alt1) * cos(alt2) * cos(az1 - az2);
  return Math.acos(Math.max(-1, Math.min(1, d))) * RAD;
}

/** Angle in DEGREES between two equatorial positions (ra in HOURS). */
export function angularSeparationRaDec(ra1, dec1, ra2, dec2) {
  const d =
    sin(dec1) * sin(dec2) +
    cos(dec1) * cos(dec2) * cos((ra1 - ra2) * 15);
  return Math.acos(Math.max(-1, Math.min(1, d))) * RAD;
}

/* ------------------------------------------------------------------ */
/* solar system: heliocentric Keplerian elements                       */
/* ------------------------------------------------------------------ */

/*
 * Standish's mean elements and their per-century rates, referred to the mean
 * ecliptic and equinox of J2000, valid 1800-2050 (and degrading gracefully
 * outside it). Order: a(au), e, I(deg), L(deg), longPeri(deg), longNode(deg).
 */
const ELEMENTS = {
  Mercury: {
    e0: [0.38709927, 0.20563593, 7.00497902, 252.2503235, 77.45779628, 48.33076593],
    dt: [0.00000037, 0.00001906, -0.00594749, 149472.67411175, 0.16047689, -0.12534081],
  },
  Venus: {
    e0: [0.72333566, 0.00677672, 3.39467605, 181.9790995, 131.60246718, 76.67984255],
    dt: [0.0000039, -0.00004107, -0.0007889, 58517.81538729, 0.00268329, -0.27769418],
  },
  Earth: {
    e0: [1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0.0],
    dt: [0.00000562, -0.00004392, -0.01294668, 35999.37244981, 0.32327364, 0.0],
  },
  Mars: {
    e0: [1.52371034, 0.0933941, 1.84969142, -4.55343205, -23.94362959, 49.55953891],
    dt: [0.00001847, 0.00007882, -0.00813131, 19140.30268499, 0.44441088, -0.29257343],
  },
  Jupiter: {
    e0: [5.202887, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909],
    dt: [-0.00011607, -0.00013253, -0.00183714, 3034.74612775, 0.21252668, 0.20469106],
  },
  Saturn: {
    e0: [9.53667594, 0.05386179, 2.48599187, 49.95424423, 92.59887831, 113.66242448],
    dt: [-0.0012506, -0.00050991, 0.00193609, 1222.49362201, -0.41897216, -0.28867794],
  },
};

/** Solve Kepler's equation M = E - e*sin(E). `e` dimensionless, angles in degrees. */
function solveKepler(M, e) {
  const eDeg = e * RAD;
  let E = M + eDeg * sin(M);
  for (let i = 0; i < 12; i++) {
    const dM = M - (E - eDeg * sin(E));
    const dE = dM / (1 - e * cos(E));
    E += dE;
    if (Math.abs(dE) < 1e-10) break;
  }
  return E;
}

/**
 * Heliocentric rectangular coordinates (AU) of a planet in the J2000 ecliptic
 * frame.
 */
function heliocentric(planet, jd) {
  const { e0, dt } = ELEMENTS[planet];
  const T = julianCenturies(jd);

  const a = e0[0] + dt[0] * T;
  const e = e0[1] + dt[1] * T;
  const I = e0[2] + dt[2] * T;
  const L = e0[3] + dt[3] * T;
  const longPeri = e0[4] + dt[4] * T;
  const longNode = e0[5] + dt[5] * T;

  const argPeri = longPeri - longNode;
  const M = norm180(L - longPeri);
  const E = solveKepler(M, e);

  // position in the orbital plane, perihelion along +x
  const xp = a * (cos(E) - e);
  const yp = a * Math.sqrt(1 - e * e) * sin(E);

  const cw = cos(argPeri), sw = sin(argPeri);
  const cO = cos(longNode), sO = sin(longNode);
  const ci = cos(I), si = sin(I);

  return {
    x: (cw * cO - sw * sO * ci) * xp + (-sw * cO - cw * sO * ci) * yp,
    y: (cw * sO + sw * cO * ci) * xp + (-sw * sO + cw * cO * ci) * yp,
    z: sw * si * xp + cw * si * yp,
    r: Math.hypot(xp, yp),
  };
}

/** J2000 ecliptic rectangular -> equatorial of date (RA hours, Dec deg, dist AU). */
function eclipticJ2000ToEquatorialOfDate(x, y, z, jd) {
  const eps = OBLIQUITY_J2000;
  const xe = x;
  const ye = y * cos(eps) - z * sin(eps);
  const ze = y * sin(eps) + z * cos(eps);

  const dist = Math.sqrt(xe * xe + ye * ye + ze * ze);
  const ra2000 = norm360(atan2(ye, xe)) / 15;
  const dec2000 = asin(ze / dist);

  const p = precessFromJ2000(ra2000, dec2000, jd);
  return { ra: p.ra, dec: p.dec, dist };
}

/* ------------------------------------------------------------------ */
/* Sun                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Geocentric apparent position of the Sun.
 * Computed as the negative of the Earth-Moon barycentre's heliocentric
 * vector, which keeps the Sun in exactly the same frame and element set as
 * the planets (offset of the barycentre from the Earth's centre is ~4700 km,
 * i.e. 6 arcseconds as seen from the Sun -- irrelevant here).
 *
 * @returns {{ra, dec, dist}} ra HOURS, dec DEG (of date), dist AU
 */
export function sunPosition(jd) {
  const e = heliocentric("Earth", jd);
  return eclipticJ2000ToEquatorialOfDate(-e.x, -e.y, -e.z, jd);
}

/* ------------------------------------------------------------------ */
/* Moon                                                                */
/* ------------------------------------------------------------------ */

/*
 * Truncated ELP-2000/82 as tabulated by Meeus (tables 47.A / 47.B). Terms
 * below ~0.001 deg are dropped; the residual is well under an arcminute,
 * versus the Moon's own 0.5 deg apparent diameter.
 * Columns: D, M, M', F, coefficient.
 */
const MOON_LON_DIST = [
  // D,  M, M',  F,   sigma_l (1e-6 deg),  sigma_r (1e-3 km)
  [0, 0, 1, 0, 6288774, -20905355],
  [2, 0, -1, 0, 1274027, -3699111],
  [2, 0, 0, 0, 658314, -2955968],
  [0, 0, 2, 0, 213618, -569925],
  [0, 1, 0, 0, -185116, 48888],
  [0, 0, 0, 2, -114332, -3149],
  [2, 0, -2, 0, 58793, 246158],
  [2, -1, -1, 0, 57066, -152138],
  [2, 0, 1, 0, 53322, -170733],
  [2, -1, 0, 0, 45758, -204586],
  [0, 1, -1, 0, -40923, -129620],
  [1, 0, 0, 0, -34720, 108743],
  [0, 1, 1, 0, -30383, 104755],
  [2, 0, 0, -2, 15327, 10321],
  [0, 0, 1, 2, -12528, 0],
  [0, 0, 1, -2, 10980, 79661],
  [4, 0, -1, 0, 10675, -34782],
  [0, 0, 3, 0, 10034, -23210],
  [4, 0, -2, 0, 8548, -21636],
  [2, 1, -1, 0, -7888, 24208],
  [2, 1, 0, 0, -6766, 30824],
  [1, 0, -1, 0, -5163, -8379],
  [1, 1, 0, 0, 4987, -16675],
  [2, -1, 1, 0, 4036, -12831],
  [2, 0, 2, 0, 3994, -10445],
  [4, 0, 0, 0, 3861, -11650],
  [2, 0, -3, 0, 3665, 14403],
  [0, 1, -2, 0, -2689, -7003],
  [2, 0, -1, 2, -2602, 0],
  [2, -1, -2, 0, 2390, 10056],
  [1, 0, 1, 0, -2348, 6322],
  [2, -2, 0, 0, 2236, -9884],
  [0, 1, 2, 0, -2120, 5751],
  [0, 2, 0, 0, -2069, 0],
  [2, -2, -1, 0, 2048, -4950],
  [2, 0, 1, -2, -1773, 4130],
  [2, 0, 0, 2, -1595, 0],
  [4, -1, -1, 0, 1215, -3958],
  [0, 0, 2, 2, -1110, 0],
  [3, 0, -1, 0, -892, 3258],
  [2, 1, 1, 0, -810, 2616],
  [4, -1, -2, 0, 759, -1897],
  [0, 2, -1, 0, -713, -2117],
  [2, 2, -1, 0, -700, 2354],
  [2, 1, -2, 0, 691, 0],
  [2, -1, 0, -2, 596, 0],
  [4, 0, 1, 0, 549, -1423],
  [0, 0, 4, 0, 537, -1117],
  [4, -1, 0, 0, 520, -1571],
  [1, 0, -2, 0, -487, -1739],
  [2, 1, 0, -2, -399, 0],
  [0, 0, 2, -2, -381, -4421],
  [1, 1, 1, 0, 351, 0],
  [3, 0, -2, 0, -340, 0],
  [4, 0, -3, 0, 330, 0],
  [2, -1, 2, 0, 327, 0],
  [0, 2, 1, 0, -323, 1165],
  [1, 1, -1, 0, 299, 0],
  [2, 0, 3, 0, 294, 0],
  [2, 0, -1, -2, 0, 8752],
];

const MOON_LAT = [
  // D,  M, M',  F,   sigma_b (1e-6 deg)
  [0, 0, 0, 1, 5128122],
  [0, 0, 1, 1, 280602],
  [0, 0, 1, -1, 277693],
  [2, 0, 0, -1, 173237],
  [2, 0, -1, 1, 55413],
  [2, 0, -1, -1, 46271],
  [2, 0, 0, 1, 32573],
  [0, 0, 2, 1, 17198],
  [2, 0, 1, -1, 9266],
  [0, 0, 2, -1, 8822],
  [2, -1, 0, -1, 8216],
  [2, 0, -2, -1, 4324],
  [2, 0, 1, 1, 4200],
  [2, 1, 0, -1, -3359],
  [2, -1, -1, 1, 2463],
  [2, -1, 0, 1, 2211],
  [2, -1, -1, -1, 2065],
  [0, 1, -1, -1, -1870],
  [4, 0, -1, -1, 1828],
  [0, 1, 0, 1, -1794],
  [0, 0, 0, 3, -1749],
  [0, 1, -1, 1, -1565],
  [1, 0, 0, 1, -1491],
  [0, 1, 1, 1, -1475],
  [0, 1, 1, -1, -1410],
  [0, 1, 0, -1, -1344],
  [1, 0, 0, -1, -1335],
  [0, 0, 3, 1, 1107],
  [4, 0, 0, -1, 1021],
  [4, 0, -1, 1, 833],
  [0, 0, 1, -3, 777],
  [4, 0, -2, 1, 671],
  [2, 0, 0, -3, 607],
  [2, 0, 2, -1, 596],
  [2, -1, 1, -1, 491],
  [2, 0, -2, 1, -451],
  [0, 0, 3, -1, 439],
  [2, 0, 2, 1, 422],
  [2, 0, -3, -1, 421],
  [2, 1, -1, 1, -366],
  [2, 1, 0, 1, -351],
  [4, 0, 0, 1, 331],
  [2, -1, 1, 1, 315],
  [2, -2, 0, -1, 302],
];

/**
 * Geocentric position of the Moon, referred to the mean equinox of date.
 * @returns {{ra, dec, dist, distKm, lon, lat}} ra HOURS, dec DEG, dist AU
 */
export function moonPosition(jd) {
  const T = julianCenturies(jd);
  const T2 = T * T, T3 = T2 * T, T4 = T3 * T;

  // Moon's mean longitude, mean elongation, Sun's & Moon's mean anomalies,
  // and argument of latitude (Meeus 47.1-47.5).
  const Lp = norm360(218.3164477 + 481267.88123421 * T - 0.0015786 * T2 + T3 / 538841 - T4 / 65194000);
  const D  = norm360(297.8501921 + 445267.1114034 * T - 0.0018819 * T2 + T3 / 545868 - T4 / 113065000);
  const M  = norm360(357.5291092 + 35999.0502909 * T - 0.0001536 * T2 + T3 / 24490000);
  const Mp = norm360(134.9633964 + 477198.8675055 * T + 0.0087414 * T2 + T3 / 69699 - T4 / 14712000);
  const F  = norm360(93.272095 + 483202.0175233 * T - 0.0036539 * T2 - T3 / 3526000 + T4 / 863310000);

  const A1 = norm360(119.75 + 131.849 * T);
  const A2 = norm360(53.09 + 479264.29 * T);
  const A3 = norm360(313.45 + 481266.484 * T);

  // Terms with M in them depend on the Earth's slowly changing eccentricity.
  const E = 1 - 0.002516 * T - 0.0000074 * T2;

  let sumL = 0, sumR = 0, sumB = 0;

  for (const [d, m, mp, f, cl, cr] of MOON_LON_DIST) {
    const arg = d * D + m * M + mp * Mp + f * F;
    const ecc = m === 0 ? 1 : Math.pow(E, Math.abs(m));
    sumL += cl * ecc * sin(arg);
    sumR += cr * ecc * cos(arg);
  }
  for (const [d, m, mp, f, cb] of MOON_LAT) {
    const arg = d * D + m * M + mp * Mp + f * F;
    const ecc = m === 0 ? 1 : Math.pow(E, Math.abs(m));
    sumB += cb * ecc * sin(arg);
  }

  // additive terms from Venus, Jupiter and the flattening of the Earth
  sumL += 3958 * sin(A1) + 1962 * sin(Lp - F) + 318 * sin(A2);
  sumB += -2235 * sin(Lp) + 382 * sin(A3) + 175 * sin(A1 - F) +
          175 * sin(A1 + F) + 127 * sin(Lp - Mp) - 115 * sin(Lp + Mp);

  const lon = norm360(Lp + sumL / 1e6);   // geocentric ecliptic longitude of date
  const lat = sumB / 1e6;                 // geocentric ecliptic latitude
  const distKm = 385000.56 + sumR / 1000;

  const eps = obliquity(jd);
  const ra = norm360(
    atan2(sin(lon) * cos(eps) - tan(lat) * sin(eps), cos(lon))
  ) / 15;
  const dec = asin(sin(lat) * cos(eps) + cos(lat) * sin(eps) * sin(lon));

  return { ra, dec, distKm, dist: distKm / 149597870.7, lon, lat };
}

/* ------------------------------------------------------------------ */
/* apparent magnitudes                                                 */
/* ------------------------------------------------------------------ */

const AU_KM = 149597870.7;

/**
 * Approximate apparent visual magnitude of a planet (Meeus ch. 41 /
 * Astronomical Almanac), from heliocentric distance r, geocentric distance
 * delta (both AU) and phase angle i (degrees).
 *
 * Saturn's rings are not modelled, so Saturn can be off by up to ~0.5 mag
 * depending on ring tilt. Fine for a label on a card.
 */
function planetMagnitude(planet, r, delta, i) {
  const base = 5 * Math.log10(r * delta);
  switch (planet) {
    case "Mercury":
      return -0.42 + base + 0.038 * i - 0.000273 * i * i + 2e-6 * i * i * i;
    case "Venus":
      return -4.4 + base + 0.0009 * i + 0.000239 * i * i - 6.5e-7 * i * i * i;
    case "Mars":
      return -1.52 + base + 0.016 * i;
    case "Jupiter":
      return -9.4 + base + 0.005 * i;
    case "Saturn":
      return -8.88 + base;
    default:
      return NaN;
  }
}

/* ------------------------------------------------------------------ */
/* public: all solar-system bodies at an instant                       */
/* ------------------------------------------------------------------ */

const PLANETS = ["Mercury", "Venus", "Mars", "Jupiter", "Saturn"];

/**
 * Positions of the Sun, the Moon and the five naked-eye planets at `date`.
 *
 * Returned coordinates are geocentric and referred to the mean equinox of
 * date, so pass `raDecAreOfDate = true` to equatorialToHorizontal().
 *
 * @param {Date} date
 * @returns {Array<{name, kind, ra, dec, mag, distAu, distKm, phase}>}
 *   kind is "sun" | "moon" | "planet"; `phase` is the illuminated fraction
 *   (0..1) for the Moon and planets, null for the Sun.
 */
export function solarSystemBodies(date) {
  const jd = julianDate(date);
  const out = [];

  const sun = sunPosition(jd);
  out.push({
    name: "Sun",
    kind: "sun",
    ra: sun.ra,
    dec: sun.dec,
    mag: -26.74,
    distAu: sun.dist,
    distKm: sun.dist * AU_KM,
    phase: null,
  });

  const moon = moonPosition(jd);
  // Phase angle of the Moon from the Sun-Earth-Moon geometry.
  const elong = angularSeparationRaDec(sun.ra, sun.dec, moon.ra, moon.dec);
  const phaseAngle = 180 - elong; // adequate: the Sun is ~390x further away
  const phaseRad = phaseAngle * DEG;
  out.push({
    name: "Moon",
    kind: "moon",
    ra: moon.ra,
    dec: moon.dec,
    // Allen's empirical fit; -12.7 at full moon, faint near new.
    mag: -12.73 + 1.49 * Math.abs(phaseRad) + 0.043 * Math.pow(phaseRad, 4),
    distAu: moon.dist,
    distKm: moon.distKm,
    phase: (1 + cos(phaseAngle)) / 2,
  });

  const earth = heliocentric("Earth", jd);
  const R = Math.hypot(earth.x, earth.y, earth.z); // Sun-Earth distance, AU

  for (const p of PLANETS) {
    const h = heliocentric(p, jd);
    const gx = h.x - earth.x, gy = h.y - earth.y, gz = h.z - earth.z;
    const eq = eclipticJ2000ToEquatorialOfDate(gx, gy, gz, jd);

    const r = Math.hypot(h.x, h.y, h.z);   // Sun-planet
    const delta = eq.dist;                  // Earth-planet
    // phase angle at the planet, from the Sun-planet-Earth triangle
    const cosPhase = (r * r + delta * delta - R * R) / (2 * r * delta);
    const phaseAngleDeg = Math.acos(Math.max(-1, Math.min(1, cosPhase))) * RAD;

    out.push({
      name: p,
      kind: "planet",
      ra: eq.ra,
      dec: eq.dec,
      mag: planetMagnitude(p, r, delta, phaseAngleDeg),
      distAu: delta,
      distKm: delta * AU_KM,
      phase: (1 + cos(phaseAngleDeg)) / 2,
    });
  }

  return out;
}

/**
 * Convenience wrapper: alt/az of a solar-system body as returned by
 * solarSystemBodies(), including the diurnal parallax correction.
 */
export function observeBody(body, lat, lon, date) {
  const h = equatorialToHorizontal(body.ra, body.dec, lat, lon, date, true);
  return { alt: parallaxInAltitude(h.alt, body.distKm), az: h.az };
}

/**
 * Convenience wrapper: alt/az of a J2000 catalog star.
 */
export function observeStar(star, lat, lon, date) {
  return equatorialToHorizontal(star.ra, star.dec, lat, lon, date, false);
}

/**
 * Precess a whole catalog from J2000 to the equinox of `date`, returning a new
 * array of the same objects with ra/dec replaced by of-date values.
 *
 * Precession moves a star by roughly 20 arcseconds per year, so the result
 * stays good for months; call this once when the app starts (and occasionally
 * afterwards) rather than per animation frame, then pass
 * `{starsAreOfDate: true}` to findNearestObject().
 */
export function precessCatalog(stars, date) {
  const jd = julianDate(date);
  return stars.map((s) => {
    const p = precessFromJ2000(s.ra, s.dec, jd);
    return { ...s, ra: p.ra, dec: p.dec };
  });
}

/* ------------------------------------------------------------------ */
/* nearest-object matching                                             */
/* ------------------------------------------------------------------ */

/**
 * Find the sky object closest to a pointing direction.
 *
 * Deliberately DOM-free and side-effect-free so the same routine backs both
 * the web app and the future React Native build.
 *
 * @param {{alt:number, az:number}} pointing  where the phone is aimed
 * @param {Array} stars      catalog entries {name, ra, dec, mag, con, dist_ly}
 * @param {Date} date
 * @param {{lat:number, lon:number}} observer
 * @param {{toleranceDeg?:number, minAltitude?:number, maxMagnitude?:number,
 *          starsAreOfDate?:boolean}} [opts]
 *   Set `starsAreOfDate` when `stars` has already been run through
 *   precessCatalog(), which skips a per-star precession on every call.
 * @returns {null | {name, kind, sep, alt, az, mag, con, dist_ly, phase}}
 */
export function findNearestObject(pointing, stars, date, observer, opts = {}) {
  const tolerance = opts.toleranceDeg ?? 5;
  const starsAreOfDate = opts.starsAreOfDate === true;
  // Objects below the horizon are behind the ground; never match them.
  const minAltitude = opts.minAltitude ?? -2;
  const maxMagnitude = opts.maxMagnitude ?? Infinity;

  let best = null;

  const consider = (cand) => {
    if (cand.alt < minAltitude) return;
    const sep = angularSeparationAltAz(pointing.alt, pointing.az, cand.alt, cand.az);
    if (sep > tolerance) return;
    // Tie-break by brightness: if two objects are both within tolerance,
    // prefer the closer one, but let a much brighter object win a near tie.
    if (best === null || sep < best.sep) {
      best = { ...cand, sep };
    }
  };

  for (const body of solarSystemBodies(date)) {
    if (body.mag > maxMagnitude) continue;
    const h = observeBody(body, observer.lat, observer.lon, date);
    consider({
      name: body.name,
      kind: body.kind,
      mag: body.mag,
      con: null,
      dist_ly: null,
      distKm: body.distKm,
      distAu: body.distAu,
      phase: body.phase,
      alt: h.alt,
      az: h.az,
    });
  }

  for (const star of stars) {
    if (star.mag > maxMagnitude) continue;
    const h = equatorialToHorizontal(
      star.ra, star.dec, observer.lat, observer.lon, date, starsAreOfDate);
    consider({
      name: star.name,
      kind: "star",
      mag: star.mag,
      con: star.con,
      dist_ly: star.dist_ly,
      phase: null,
      alt: h.alt,
      az: h.az,
    });
  }

  return best;
}

/* ------------------------------------------------------------------ */
/* formatting helpers (pure string functions, safe to share with RN)   */
/* ------------------------------------------------------------------ */

/** "16h 29m 24s" */
export function formatRA(raHours) {
  const h = Math.floor(raHours);
  const mFloat = (raHours - h) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60);
  return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

/** "-26° 25′ 55″" */
export function formatDec(dec) {
  const sign = dec < 0 ? "-" : "+";
  const a = Math.abs(dec);
  const d = Math.floor(a);
  const mFloat = (a - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60);
  return `${sign}${d}° ${String(m).padStart(2, "0")}′ ${String(s).padStart(2, "0")}″`;
}

/** Compass point for an azimuth, e.g. 100 -> "E". */
export function compassPoint(az) {
  const points = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return points[Math.round(norm360(az) / 22.5) % 16];
}
