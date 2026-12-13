#!/usr/bin/env python3
"""Turn an Ink & Strata asset pack into the masks the app serves.

Usage (run from the repository root, with Python's isolated mode):

    python3 -I scripts/ink/build_masks.py <unpacked-pack-dir> "<pack name>"

A pack holds 8-bit grayscale PNGs where black means no ink and white means
full ink. Each one becomes a WebP whose colour is plain white and whose
alpha channel is that luminance, so CSS `mask-image` can paint it with any
token (`--ink`, `--accent`, or the plate's background for occlusion).

The alpha channel is stored with WebP's alpha quantisation at quality 70:
on these engravings that averages under 1/255 difference from the source
(at most about 10/255 on single pixels), which is invisible at phone size
and roughly halves the files. Sizes are a performance target, not a reason
to soften the artwork: raise ALPHA_QUALITY if a plate ever looks worse.

Writes assets/ink/art/*.webp and assets/ink/art/manifest.json. This is a
working tool, not part of the app: Pillow is needed only to run it.
"""

import hashlib
import json
import os
import sys

from PIL import Image

ALPHA_QUALITY = 70
OUT_DIR = os.path.join("assets", "ink", "art")

# source file in the pack -> (served name, colour token, role, expected size)
ASSETS = {
    "landscape_sky.png":      ("landscape-sky.webp", "--accent", "landscape layer 1: sky with the moon", (1536, 1024)),
    "occlusion/far.png":      ("landscape-occlusion-far.webp", "--art-bg", "solid silhouette under the far ridge", (1536, 1024)),
    "landscape_far.png":      ("landscape-far.webp", "--ink", "landscape layer 2: far mountains", (1536, 1024)),
    "occlusion/mid.png":      ("landscape-occlusion-mid.webp", "--art-bg", "solid silhouette under the middle band", (1536, 1024)),
    "landscape_mid.png":      ("landscape-mid.webp", "--ink", "landscape layer 3: middle band with mist", (1536, 1024)),
    "occlusion/fg.png":       ("landscape-occlusion-fg.webp", "--art-bg", "solid silhouette under the foreground", (1536, 1024)),
    "landscape_fg.png":       ("landscape-fg.webp", "--ink", "landscape layer 4: foreground rocks and tree", (1536, 1024)),
    "landscape_accent.png":   ("landscape-accent.webp", "--accent", "accent lines, aligned with the middle band", (1536, 1024)),
    "header_mountain_ink.png":    ("header-mountain-ink.webp", "--ink", "artist header fallback: mountain", (1536, 1024)),
    "header_mountain_accent.png": ("header-mountain-accent.webp", "--accent", "artist header fallback: mountain, accent", (1536, 1024)),
    "header_ocean_ink.png":       ("header-ocean-ink.webp", "--ink", "artist header fallback: ocean", (1536, 1024)),
    "header_ocean_accent.png":    ("header-ocean-accent.webp", "--accent", "artist header fallback: ocean, accent", (1536, 1024)),
    "header_forest_ink.png":      ("header-forest-ink.webp", "--ink", "artist header fallback: forest", (1536, 1024)),
    "header_forest_accent.png":   ("header-forest-accent.webp", "--accent", "artist header fallback: forest, accent", (1536, 1024)),
    "sun.png":  ("sun.webp", "--accent", "celestial: sun", (1024, 1024)),
    "moon.png": ("moon.webp", "--accent", "celestial: moon", (1024, 1024)),
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def main(pack_dir, pack_name):
    pack_dir = os.path.realpath(pack_dir)
    os.makedirs(OUT_DIR, exist_ok=True)
    files = {}
    for src_name, (out_name, token, role, size) in ASSETS.items():
        src = os.path.realpath(os.path.join(pack_dir, src_name))
        if not src.startswith(pack_dir + os.sep) or not os.path.isfile(src):
            sys.exit(f"missing or outside the pack: {src_name}")
        with Image.open(src) as im:
            if im.format != "PNG":
                sys.exit(f"{src_name}: expected PNG, got {im.format}")
            if im.size != size:
                sys.exit(f"{src_name}: expected {size}, got {im.size}")
            lum = im.convert("L")
        white = Image.new("L", lum.size, 255)
        rgba = Image.merge("RGBA", (white, white, white, lum))
        out = os.path.join(OUT_DIR, out_name)
        rgba.save(out, "WEBP", quality=90, alpha_quality=ALPHA_QUALITY, method=6, exact=False)
        files[out_name] = {
            "role": role,
            "colour": token,
            "width": size[0],
            "height": size[1],
            "bytes": os.path.getsize(out),
            "source": src_name,
            "sourceSha256": sha256(src),
        }
        print(f"{out_name:34} {files[out_name]['bytes'] // 1024:4d} KB  <- {src_name}")

    manifest = {
        "pack": pack_name,
        "producedWith": "ChatGPT image generation, from the approved Ink & Strata engravings, to the specification in PR #181",
        "encoding": f"WebP, white RGB with the source luminance as alpha (alpha_quality {ALPHA_QUALITY})",
        "landscapeOrder": [
            "landscape-sky.webp", "landscape-occlusion-far.webp", "landscape-far.webp",
            "landscape-occlusion-mid.webp", "landscape-mid.webp", "landscape-occlusion-fg.webp",
            "landscape-fg.webp", "landscape-accent.webp",
        ],
        "parallaxMaxPx": 24,
        "limitations": [
            "Far and middle layers carry about 104 px of reconstructed texture below each ridge, hidden by the nearer silhouettes; small shifts only (24 px tested).",
            "The moon is an isolated disc of about 646 px scaled to 718 px on a 1024 canvas.",
            "Header fallbacks fade to an empty left zone for the artist name.",
        ],
        "files": files,
    }
    with open(os.path.join(OUT_DIR, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    total = sum(v["bytes"] for v in files.values())
    print(f"{len(files)} files, {total // 1024} KB in all")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
