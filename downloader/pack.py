#!/usr/bin/env python3
"""Pack chapter folders of page images into CBZ files the reader app can import.

Input layout (what image-saver produces):

    <source>/<chapter number>/<page number>.jpg

Output: one .cbz (a plain ZIP) per group of chapters, e.g.

    library/one-piece/One Piece 0001-0020.cbz

Each CBZ holds a manga.json manifest plus the pages as
"<chapter>/<page>.<ext>". The app reads the manifest to know the series, so
every CBZ of a series merges into one entry in the library. Images are stored
uncompressed (JPEGs don't shrink further), which also makes importing faster.

With --ocr (default: the project's ocr/ folder, if it exists) each page's mokuro JSON,
"<ocr>/<chapter>/<page>.json", is added slimmed down as "<chapter>/<page>.json"
(page size plus each text block's box, direction, lines and line boxes) and listed in the manifest
under the chapter's "ocr".

Packing is incremental: an existing CBZ is skipped unless the chapters in it
changed (new or different pages, or a group that was incomplete last time).

Each file also says which chapter numbers it "covers" (e.g. from 121 up to, not including,
141; the last file is open-ended). Importing it removes chapters in that span that the file
doesn't have, so a corrected set replaces a wrongly numbered one. Left out with --chapters,
where a file may hold only part of its span.

Examples:
    python3 downloader/pack.py ~/automation-tools/image-saver/output --title "One Piece"
    python3 downloader/pack.py SRC --title "One Piece" --per-file 10 --chapters 1-50
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"}
FORMAT_VERSION = 1


def natural_key(text: str):
    """Sort "2" before "10", and handle "10.5"-style names."""
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", text)]


def chapter_number(name: str) -> float | None:
    match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*", name)
    return float(match.group(1)) if match else None


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "manga"


def parse_range(spec: str | None):
    if not spec:
        return None
    lo, _, hi = spec.partition("-")
    return float(lo), float(hi or lo)


def find_chapters(source: Path, chapter_range):
    chapters = []
    for folder in sorted((p for p in source.iterdir() if p.is_dir()), key=lambda p: natural_key(p.name)):
        number = chapter_number(folder.name)
        if number is None:
            print(f"  skipping folder with non-numeric name: {folder.name}", file=sys.stderr)
            continue
        if chapter_range and not (chapter_range[0] <= number <= chapter_range[1]):
            continue
        pages = sorted(
            (p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS),
            key=lambda p: natural_key(p.name),
        )
        if not pages:
            print(f"  skipping empty chapter folder: {folder.name}", file=sys.stderr)
            continue
        chapters.append({"number": number, "folder": folder, "pages": pages})
    chapters.sort(key=lambda c: c["number"])
    return chapters


def fmt_number(number: float) -> str:
    return str(int(number)) if number == int(number) else str(number)


def group_file_name(title: str, group) -> str:
    first, last = fmt_number(group[0]["number"]), fmt_number(group[-1]["number"])
    span = first.zfill(4) if first == last else f"{first.zfill(4)}-{last.zfill(4)}"
    safe_title = re.sub(r'[\\/:*?"<>|]', "", title).strip() or "Manga"
    return f"{safe_title} {span}.cbz"


def line_box(quad):
    xs, ys = [p[0] for p in quad], [p[1] for p in quad]
    return [round(min(xs)), round(min(ys)), round(max(xs)), round(max(ys))]


def slim_ocr(path: Path):
    """The parts of a mokuro page JSON the app uses, or None if missing or unreadable."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return {
            "w": data["img_width"],
            "h": data["img_height"],
            "blocks": [
                {
                    "box": [round(v) for v in b["box"]],
                    "v": bool(b.get("vertical")),
                    "lines": b["lines"],
                    # each line's bounding box, so the app can find the word under a tap
                    "lb": [line_box(q) for q in b.get("lines_coords", [])],
                }
                for b in data.get("blocks", [])
                if any(line.strip() for line in b.get("lines", []))
            ],
        }
    except (OSError, ValueError, KeyError, TypeError):
        return None


def attach_ocr(chapters, ocr_root: Path | None):
    """Add chapter["ocr"]: one slimmed page JSON (or None) per page."""
    missing = 0
    for chapter in chapters:
        folder = ocr_root / chapter["folder"].name if ocr_root else None
        chapter["ocr"] = [slim_ocr(folder / f"{p.stem}.json") if folder else None for p in chapter["pages"]]
        missing += sum(o is None for o in chapter["ocr"])
    return missing


def build_manifest(title: str, series_id: str, group, covers=None):
    manifest = {
        "format": "manga-reader",
        "version": FORMAT_VERSION,
        "series": {"id": series_id, "title": title, "direction": "rtl"},
        "chapters": [],
    }
    if covers:
        manifest["covers"] = covers
    for chapter in group:
        folder = fmt_number(chapter["number"])
        entry = {
            "number": int(chapter["number"]) if chapter["number"].is_integer() else chapter["number"],
            "title": f"Chapter {folder}",
            "pages": [f"{folder}/{i:03d}{p.suffix.lower()}" for i, p in enumerate(chapter["pages"])],
        }
        if any(chapter.get("ocr") or []):
            entry["ocr"] = [f"{folder}/{i:03d}.json" if o else None for i, o in enumerate(chapter["ocr"])]
        manifest["chapters"].append(entry)
    return manifest


def existing_manifest(path: Path):
    try:
        with zipfile.ZipFile(path) as zf:
            return json.loads(zf.read("manga.json"))
    except (OSError, KeyError, zipfile.BadZipFile, json.JSONDecodeError):
        return None


def same_images(path: Path, manifest, group):
    """Do the images in an existing CBZ have the sizes of the source files?"""
    try:
        with zipfile.ZipFile(path) as zf:
            return all(
                zf.getinfo(arcname).file_size == src.stat().st_size
                for chapter, entry in zip(group, manifest["chapters"])
                for src, arcname in zip(chapter["pages"], entry["pages"])
            )
    except (OSError, KeyError, zipfile.BadZipFile):
        return False


def write_cbz(path: Path, manifest, group):
    tmp = path.with_suffix(".cbz.part")
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("manga.json", json.dumps(manifest, ensure_ascii=False, indent=1))
        for chapter, entry in zip(group, manifest["chapters"]):
            for src, arcname in zip(chapter["pages"], entry["pages"]):
                zf.write(src, arcname)
            for data, arcname in zip(chapter.get("ocr") or [], entry.get("ocr") or []):
                if data and arcname:
                    zf.writestr(arcname, json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    tmp.replace(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path, help="folder that contains one sub-folder per chapter")
    parser.add_argument("--title", required=True, help='series title shown in the app, e.g. "One Piece"')
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parent.parent / "library",
                        help="output root (default: the project's library/ folder)")
    parser.add_argument("--per-file", type=int, default=20, help="chapters per CBZ (default 20)")
    parser.add_argument("--chapters", help="only pack this range, e.g. 1-100")
    parser.add_argument("--ocr", type=Path, default=None,
                        help="mokuro OCR folder with <chapter>/<page>.json (default: the project's ocr/ if present)")
    parser.add_argument("--no-ocr", action="store_true", help="don't embed OCR text")
    parser.add_argument("--force", action="store_true", help="rewrite CBZs even if unchanged")
    args = parser.parse_args(argv)

    if not args.source.is_dir():
        parser.error(f"source folder not found: {args.source}")
    if args.per_file < 1:
        parser.error("--per-file must be at least 1")

    series_id = slugify(args.title)
    out_dir = args.out / series_id
    out_dir.mkdir(parents=True, exist_ok=True)

    chapters = find_chapters(args.source, parse_range(args.chapters))
    if not chapters:
        print("No chapters found.")
        return 1

    ocr_root = None
    if not args.no_ocr:
        ocr_root = args.ocr or Path(__file__).resolve().parent.parent / "ocr"
        if not ocr_root.is_dir():
            if args.ocr:
                parser.error(f"OCR folder not found: {args.ocr}")
            ocr_root = None
    missing = attach_ocr(chapters, ocr_root)
    if ocr_root:
        print(f"OCR from {ocr_root}" + (f" ({missing} pages without OCR)" if missing else ""))

    # Group by fixed chapter-number blocks (1-20, 21-40, ...) so a file's
    # contents stay stable when new chapters are downloaded later.
    groups: dict[int, list] = {}
    for chapter in chapters:
        block = (int(chapter["number"]) - 1) // args.per_file if chapter["number"] >= 1 else 0
        groups.setdefault(block, []).append(chapter)

    written = skipped = 0
    total_pages = sum(len(c["pages"]) for c in chapters)
    for block in sorted(groups):
        group = groups[block]
        covers = None if args.chapters else {
            "from": block * args.per_file + 1 if block else 0,
            "to": None if block == max(groups) else (block + 1) * args.per_file + 1,
        }
        manifest = build_manifest(args.title, series_id, group, covers)
        path = out_dir / group_file_name(args.title, group)
        if not args.force and path.exists() and existing_manifest(path) == manifest and same_images(path, manifest, group):
            skipped += 1
            continue
        # A group that grew (more chapters downloaded) gets a new file name; drop the old one.
        for old in out_dir.glob("*.cbz"):
            old_manifest = existing_manifest(old)
            if old != path and old_manifest and {c["number"] for c in old_manifest["chapters"]} <= {
                c["number"] for c in manifest["chapters"]
            }:
                old.unlink()
        write_cbz(path, manifest, group)
        written += 1
        size_mb = path.stat().st_size / 1e6
        print(f"  wrote {path.name}  ({len(group)} chapters, {size_mb:.0f} MB)")

    print(
        f"\n{len(chapters)} chapters, {total_pages} pages -> {out_dir}\n"
        f"{written} file(s) written, {skipped} unchanged."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
