#!/usr/bin/env python3
"""Print a webpack module by numeric id from minified bundles.

usage: modid.py DIR_OR_FILE ID [MAX_CHARS]
Data is only read, never executed."""
import os, re, sys

path, mid = sys.argv[1], sys.argv[2]
mx = int(sys.argv[3]) if len(sys.argv) > 3 else 6000
files = []
if os.path.isdir(path):
    files = [os.path.join(path, f) for f in sorted(os.listdir(path)) if f.endswith(".js")]
else:
    files = [path]
rx = re.compile(r'(?:^|[,{])' + re.escape(mid) + r':\((?:e|t|r|n|o),(?:t|n|r|e),(?:n|r|e|t)\)=>\{')
found = False
for fp in files:
    data = open(fp, encoding="utf-8", errors="replace").read()
    for m in rx.finditer(data):
        found = True
        # module ends at the next module boundary of the same shape
        nxt = re.compile(r'\},\d{3,7}:\((?:e|t|r|n|o),(?:t|n|r|e),(?:n|r|e|t)\)=>\{').search(data, m.end())
        end = nxt.start() + 1 if nxt else min(len(data), m.start() + mx)
        body = data[m.start(): end]
        print(f"=== {os.path.basename(fp)} @ {m.start()} len={len(body)} ===")
        print(body[:mx] if len(body) > mx else body)
        print()
if not found:
    sys.exit("module id not found: " + mid)
