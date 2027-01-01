#!/usr/bin/env python3
"""Set app/sw.js VERSION to a hash of the app files.

Run before deploying: a changed VERSION makes installed copies of the app fetch
the new files the next time they open with an internet connection.

--release (used by the Pages workflow) first writes the build number the app shows into
app/js/version.js: the number of commits that changed app/, and the date of the last one.
Needs the full git history.
"""

import hashlib
import re
import subprocess
import sys
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "app"
SW = APP / "sw.js"

if "--release" in sys.argv:
    def git(*args):
        return subprocess.run(["git", *args], cwd=APP.parent, check=True, capture_output=True, text=True).stdout.strip()

    build = f"v{git('rev-list', '--count', 'HEAD', '--', 'app')} · {git('log', '-1', '--format=%cs', '--', 'app')}"
    js = APP / "js" / "version.js"
    js.write_text(re.sub(r'BUILD = "[^"]*"', f'BUILD = "{build}"', js.read_text()))
    print(f"version.js BUILD = {build}")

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
