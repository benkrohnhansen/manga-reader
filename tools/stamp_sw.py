#!/usr/bin/env python3
"""Set app/sw.js VERSION to a hash of the app files.

Run before deploying: a changed VERSION makes installed copies of the app fetch
the new files the next time they open with an internet connection.
"""

import hashlib
import re
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "app"
SW = APP / "sw.js"

source = SW.read_text()
files = re.search(r"const FILES = \[(.*?)\];", source, re.S).group(1)
paths = [p for p in re.findall(r'"([^"]+)"', files) if p != "./"]

digest = hashlib.sha256()
for rel in sorted(paths):
    digest.update(rel.encode())
    digest.update((APP / rel).read_bytes())
version = digest.hexdigest()[:12]

SW.write_text(re.sub(r'const VERSION = "[^"]*";', f'const VERSION = "{version}";', source, count=1))
print(f"sw.js VERSION = {version}")
