#!/usr/bin/env python3
"""Read cookies of an Orca browser page from stdin (`orca cookie get --json`) and write a
Cookie header string for host `.stepx.com` into OUT (0600). Prints only names and lengths.

usage: cookies_to_header.py OUT < cookies.json
"""
import json, os, sys

out = sys.argv[1]
d = json.load(sys.stdin)
res = d.get("result", d)
cookies = res.get("cookies", res) if isinstance(res, dict) else res
if isinstance(cookies, dict):
    cookies = cookies.get("cookies", [])
pairs = []
for c in cookies:
    dom = str(c.get("domain", ""))
    name, val = c.get("name"), str(c.get("value", ""))
    if not dom.lstrip(".").endswith("stepx.com"):
        continue
    pairs.append((name, val))
    print(f"{dom:18s} {name:14s} len={len(val):3d} httpOnly={c.get('httpOnly')} expires={c.get('expires')}")
header = "; ".join(f"{n}={v}" for n, v in pairs)
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write(header)
print(f"wrote {len(pairs)} cookies ({len(header)} bytes) to {out}")
