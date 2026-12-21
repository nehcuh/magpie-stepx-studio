#!/usr/bin/env python3
"""Print a webpack module (or N chars before a match) from a minified bundle.

usage:
  mod.py before MATCH_REGEX BEFORE_CHARS FILE        # text before a match
  mod.py module MATCH_REGEX FILE [MAX]               # from enclosing module start to match + MAX
Data is only read, never executed."""
import re, sys

def main():
    mode, pat, path = sys.argv[1], sys.argv[2], sys.argv[3]
    data = open(path, encoding="utf-8", errors="replace").read()
    m = re.search(pat, data)
    if not m:
        sys.exit("no match")
    if mode == "before":
        n = int(sys.argv[4])
        print(data[max(0, m.start() - n): m.end()])
    elif mode == "module":
        mx = int(sys.argv[4]) if len(sys.argv) > 4 else 0
        starts = [x for x in re.finditer(r'(?:^|[,{])\d{3,7}:\(e,t,n\)=>\{', data[: m.start()])]
        s = starts[-1].start() if starts else 0
        print(f"[module starts at {s}, match at {m.start()}]")
        print(data[s: m.end() + mx])
    else:
        sys.exit("bad mode")

main()
