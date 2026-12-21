#!/usr/bin/env python3
"""List distinct `case"..."` labels and their counts per file.
usage: cases.py DIR [SUBSTRING]"""
import os, re, sys, collections

d = sys.argv[1]
sub = sys.argv[2] if len(sys.argv) > 2 else ""
rx = re.compile(r'case"([^"]+)"')
for f in sorted(os.listdir(d)):
    if not f.endswith(".js"):
        continue
    data = open(os.path.join(d, f), encoding="utf-8", errors="replace").read()
    labels = [m.group(1) for m in rx.finditer(data)]
    labels = [l for l in labels if sub in l]
    if not labels:
        continue
    c = collections.Counter(labels)
    print(f"## {f} ({len(labels)})")
    print("  " + "  ".join(sorted(c)))
