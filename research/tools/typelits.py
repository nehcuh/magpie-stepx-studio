#!/usr/bin/env python3
"""List distinct values of `type:"..."` / `type:"..."` object-literal keys in minified JS.
usage: typelits.py DIR [MIN_COUNT]"""
import os, re, sys, collections

d = sys.argv[1]
minc = int(sys.argv[2]) if len(sys.argv) > 2 else 1
rx = re.compile(r'\btype:"([a-zA-Z][A-Za-z0-9_.:\-]*)"')
c = collections.Counter()
where = collections.defaultdict(set)
for f in sorted(os.listdir(d)):
    if not f.endswith(".js"):
        continue
    data = open(os.path.join(d, f), encoding="utf-8", errors="replace").read()
    for m in rx.finditer(data):
        c[m.group(1)] += 1
        where[m.group(1)].add(f.split("-")[0].split(".")[0])
for k, v in sorted(c.items(), key=lambda kv: (kv[0].count("."), kv[0])):
    if v >= minc and ("." in k or "_" in k):
        print(f"{v:4d}  {k:40s} {sorted(where[k])[:6]}")
