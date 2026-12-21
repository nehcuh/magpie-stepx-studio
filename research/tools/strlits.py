#!/usr/bin/env python3
"""Count string literals containing a dot/underscore-separated token pattern in a file.
usage: strlits.py FILE REGEX [MIN_LEN]"""
import re, sys, collections

path, pat = sys.argv[1], sys.argv[2]
minlen = int(sys.argv[3]) if len(sys.argv) > 3 else 4
data = open(path, encoding="utf-8", errors="replace").read()
rx = re.compile(pat)
c = collections.Counter(m.group(0) for m in rx.finditer(data))
for k, v in sorted(c.items()):
    if len(k) >= minlen:
        print(f"{v:4d} {k}")
