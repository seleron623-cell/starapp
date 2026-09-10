#!/usr/bin/env python3
"""
build_catalog.py -- one-off generator for js/stars.json

Downloads the HYG Database (public domain / CC BY-SA 4.0 mix, see the repo)
from https://github.com/astronexus/HYG-Database, filters it down to
naked-eye stars, and emits a compact JSON array:

    [{"name", "ra", "dec", "mag", "con", "dist_ly"}, ...]

  ra      J2000 right ascension, in HOURS (0..24)
  dec     J2000 declination, in DEGREES (-90..+90)
  mag     apparent visual magnitude
  con     3-letter IAU constellation abbreviation ("Ori", "UMa", ...)
  dist_ly distance in light years, or null when HYG has no usable parallax

You do NOT need to run this to use the app -- js/stars.json is checked in.
Re-run it only if you want a different magnitude cutoff.

Usage:
    python3 scripts/build_catalog.py                  # default: mag <= 4.5
    python3 scripts/build_catalog.py --max-mag 3.5
    python3 scripts/build_catalog.py --source /path/to/hyg_v38.csv.gz
"""

import argparse
import csv
import gzip
import io
import json
import os
import sys
import urllib.request

# HYG v3.8, the last point release of the v3-format database.
SOURCE_URL = (
    "https://raw.githubusercontent.com/astronexus/HYG-Database/"
    "main/hyg/v3/hyg_v38.csv.gz"
)

PARSEC_IN_LY = 3.261563777

# HYG stores Bayer letters as 3-letter abbreviations; render them as the
# actual Greek letter, which is what people expect to see on a star chart.
GREEK = {
    "Alp": "α", "Bet": "β", "Gam": "γ", "Del": "δ",
    "Eps": "ε", "Zet": "ζ", "Eta": "η", "The": "θ",
    "Iot": "ι", "Kap": "κ", "Lam": "λ", "Mu": "μ",
    "Nu": "ν", "Xi": "ξ", "Omi": "ο", "Pi": "π",
    "Rho": "ρ", "Sig": "σ", "Tau": "τ", "Ups": "υ",
    "Phi": "φ", "Chi": "χ", "Psi": "ψ", "Ome": "ω",
}


def fetch(source):
    """Return the decoded CSV text of the HYG database."""
    if source and os.path.exists(source):
        sys.stderr.write("reading local %s\n" % source)
        raw = open(source, "rb").read()
    else:
        url = source or SOURCE_URL
        sys.stderr.write("downloading %s\n" % url)
        req = urllib.request.Request(url, headers={"User-Agent": "starapp-catalog/1.0"})
        with urllib.request.urlopen(req, timeout=300) as r:
            raw = r.read()
        sys.stderr.write("  got %d bytes\n" % len(raw))
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return raw.decode("utf-8", "replace")


def designation(row):
    """Human-readable name, best available: proper > Bayer/Flamsteed > catalog id."""
    proper = (row.get("proper") or "").strip()
    if proper:
        return proper

    con = (row.get("con") or "").strip()
    bayer = (row.get("bayer") or "").strip()
    flam = (row.get("flam") or "").strip()

    if bayer and con:
        # "Alp" -> greek letter; superscripts like "Alp1" keep their digit.
        letters = "".join(c for c in bayer if c.isalpha())
        digits = "".join(c for c in bayer if c.isdigit())
        glyph = GREEK.get(letters.capitalize(), bayer)
        return "%s%s %s" % (glyph, digits, con)
    if flam and con:
        return "%s %s" % (flam, con)

    for key, prefix in (("hr", "HR "), ("hd", "HD "), ("hip", "HIP ")):
        val = (row.get(key) or "").strip()
        if val:
            return prefix + val
    return "HYG " + (row.get("id") or "?").strip()


def build(text, max_mag):
    reader = csv.DictReader(io.StringIO(text))

    # HYG lists the components of a multiple star as separate rows with nearly
    # identical coordinates. To the naked eye (and to a ~5 deg crosshair match)
    # they are one object, so keep only the brightest component of each system.
    systems = {}
    scanned = 0
    for row in reader:
        scanned += 1
        if (row.get("id") or "").strip() == "0":
            continue  # row 0 is the Sun; computed live, not catalogued
        try:
            mag = float(row["mag"])
            ra = float(row["ra"])
            dec = float(row["dec"])
        except (TypeError, ValueError, KeyError):
            continue
        if mag > max_mag:
            continue

        key = (row.get("comp_primary") or "").strip() or ("id:" + row["id"])
        prev = systems.get(key)
        if prev is None or mag < prev[0]:
            systems[key] = (mag, ra, dec, row)

    stars = []
    for mag, ra, dec, row in systems.values():
        # HYG sets dist = 100000 as a sentinel for "no usable parallax".
        dist_ly = None
        try:
            pc = float(row.get("dist") or 0.0)
            if 0.0 < pc < 99999.0:
                dist_ly = round(pc * PARSEC_IN_LY, 1)
        except ValueError:
            pass

        stars.append({
            "name": designation(row),
            "ra": round(ra, 6),
            "dec": round(dec, 6),
            "mag": round(mag, 2),
            "con": (row.get("con") or "").strip() or None,
            "dist_ly": dist_ly,
        })

    stars.sort(key=lambda s: s["mag"])
    return stars, scanned


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--max-mag", type=float, default=4.5,
                    help="faintest apparent magnitude to keep (default 4.5)")
    ap.add_argument("--source", default=None,
                    help="local .csv/.csv.gz path or alternate URL")
    ap.add_argument("--out", default=None,
                    help="output path (default <repo>/js/stars.json)")
    args = ap.parse_args()

    out = args.out or os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "js", "stars.json")

    stars, scanned = build(fetch(args.source), args.max_mag)
    if not stars:
        sys.exit("error: no stars survived filtering -- is the source file the HYG v3 CSV?")

    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(stars, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")

    named = sum(1 for s in stars if not s["name"][0].isdigit()
                and " " not in s["name"][:3])
    sys.stderr.write(
        "scanned %d HYG rows -> %d stars at mag <= %.1f\n"
        "brightest: %s (%.2f)   faintest: %s (%.2f)\n"
        "wrote %s (%.1f KB)\n"
        % (scanned, len(stars), args.max_mag,
           stars[0]["name"], stars[0]["mag"],
           stars[-1]["name"], stars[-1]["mag"],
           out, os.path.getsize(out) / 1024.0))


if __name__ == "__main__":
    main()
