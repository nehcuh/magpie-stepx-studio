#!/usr/bin/env python3
"""Print FILE from the first regex match, extended by BEFORE and AFTER chars.
usage: slice.py FILE REGEX BEFORE AFTER"""
import re, sys

path, pat, before, after = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
d = open(path, encoding="utf-8", errors="replace").read()
m = re.search(pat, d)
if not m:
    sys.exit("no match")
print(f"[match at {m.start()} of {len(d)}]")
print(d[max(0, m.start() - before): m.end() + after])
