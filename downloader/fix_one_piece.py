#!/usr/bin/env python3
"""Rebuild the One Piece chapters with the right numbers (one-off repair, 2026-12-26).

image-saver started a new folder at every dark frame, so dark pages inside a chapter split it
and every later folder number was shifted. This maps each scraped folder to its real chapter
(checked against the 第N話 title pages) and writes:

    pages/<chapter>/<page>.jpg    hard links to the scraped images (no extra disk space)
    ocr/<chapter>/<page>.json     copies of the OCR, renumbered the same way

The scraped folders are never changed; the OCR in its scraped numbering is kept in
ocr-scraped/. Gaps in the page numbers (a page the scraper failed to save) are kept, so a
missing page can be dropped in later.

    python3 downloader/fix_one_piece.py [--dry-run]
"""
import argparse
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRAPED = Path.home() / "automation-tools/image-saver/output"
LAST_FOLDER, LAST_CHAPTER = 486, 463

# Folder continues the chapter before it: split at a dark page, or end-of-volume extras.
TO_PREVIOUS = {103, 119, 123, 154, 158, 202, 203, 214, 227, 312, 360, 379, 390, 391, 398, 404, 405, 414, 439}
# Folder is the first half of a two-page title spread: it opens the chapter after it.
TO_NEXT = {336, 433, 471}
# The scraper was stopped after folder 130 (chapter 127) and restarted at chapter 131.
RESTART = {131: 131}
# Folders where the site showed a whole volume: front matter, then chapters that partly repeat
# the folder before (byte-identical, so that copy is dropped). chapter -> [(folder, first, last)]
SPECIAL = {
    237: [(244, 0, 2), (245, 0, 0), (246, 0, 21)],
    238: [(246, 22, 39)],
    441: [(463, 0, 2), (464, 0, 0), (465, 0, 21)],
    442: [(465, 22, 41)],
    443: [(465, 42, 61)],
}
SPECIAL_FOLDERS = {243: 237, 244: None, 245: None, 246: 238, 461: 441, 462: 442, 463: None, 464: None, 465: 443}


def plan():
    """chapter -> [(folder, first page or None, last page or None)], in reading order."""
    chapters, current, pending = {}, 0, []
    for folder in range(1, LAST_FOLDER + 1):
        if folder in SPECIAL_FOLDERS:
            current = SPECIAL_FOLDERS[folder] or current
            continue
        if folder in TO_NEXT:
            pending.append((folder, None, None))
            continue
        if folder in TO_PREVIOUS:
            chapters[current].append((folder, None, None))
            continue
        current = RESTART.get(folder, current + 1)
        assert current not in chapters, (folder, current)
        chapters[current] = pending + [(folder, None, None)]
        pending = []
    chapters.update(SPECIAL)
    assert current == LAST_CHAPTER and not pending
    return dict(sorted(chapters.items()))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    pages, ocr, ocr_old = ROOT / "pages", ROOT / "ocr", ROOT / "ocr-scraped"
    if not args.dry_run:
        if pages.exists() or ocr_old.exists():
            sys.exit("pages/ or ocr-scraped/ already exists; the repair has already run.")
        ocr.rename(ocr_old)
    ocr_src = ocr_old if ocr_old.exists() else ocr

    total = 0
    for chapter, parts in plan().items():
        out, base, gaps = [], 0, []
        for folder, lo, hi in parts:
            nums = sorted(int(p.stem) for p in (SCRAPED / str(folder)).glob("*.jpg"))
            first, last = lo or 0, nums[-1] if hi is None else hi
            for n in range(first, last + 1):
                if n in nums:
                    out.append((folder, n, base + n - first))
                else:
                    gaps.append(base + n - first)
            base += last - first + 1
        total += len(out)
        if len(parts) > 1 or gaps or len(out) < 16:
            print(f"chapter {chapter}: {len(out)} pages from {parts}" + (f", missing page file {gaps}" if gaps else ""))
        if args.dry_run:
            continue
        (pages / str(chapter)).mkdir(parents=True)
        (ocr / str(chapter)).mkdir(parents=True)
        for folder, n, new in out:
            os.link(SCRAPED / str(folder) / f"{n}.jpg", pages / str(chapter) / f"{new}.jpg")
            src = ocr_src / str(folder) / f"{n}.json"
            if src.exists():
                shutil.copy2(src, ocr / str(chapter) / f"{new}.json")
    have = set(plan())
    print(f"{len(have)} chapters, {total} pages. Not scraped:", sorted(set(range(1, LAST_CHAPTER + 1)) - have))


if __name__ == "__main__":
    main()
