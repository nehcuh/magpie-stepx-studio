#!/usr/bin/env python3
"""Print context around regex matches in (minified) JS files.

usage: ctx.py [-b BEFORE] [-a AFTER] [-m MAX] [-f] PATTERN DIR_OR_FILE...
  -f  also print which file matched
Reads files as data only (never executed)."""
import argparse, os, re, sys

ap = argparse.ArgumentParser()
ap.add_argument("-b", type=int, default=150)
ap.add_argument("-a", type=int, default=300)
ap.add_argument("-m", type=int, default=10)
ap.add_argument("-f", action="store_true")
ap.add_argument("pattern")
ap.add_argument("paths", nargs="+")
args = ap.parse_args()
rx = re.compile(args.pattern)
files = []
for p in args.paths:
    if os.path.isdir(p):
        files += [os.path.join(p, f) for f in sorted(os.listdir(p)) if f.endswith(".js")]
    else:
        files.append(p)
n = 0
for fp in files:
    try:
        data = open(fp, encoding="utf-8", errors="replace").read()
    except OSError as e:
        print("skip", fp, e, file=sys.stderr)
        continue
    for m in rx.finditer(data):
        if n >= args.m:
            print(f"... stopped at {args.m} matches", file=sys.stderr)
            sys.exit(0)
        s, e = max(0, m.start() - args.b), min(len(data), m.end() + args.a)
        if args.f:
            print(f"--- {os.path.basename(fp)} @ {m.start()}")
        print(data[s:e].replace("\n", "\\n"))
        print()
        n += 1
print(f"[{n} match(es)]", file=sys.stderr)
