#!/usr/bin/env python3
"""Print a pulled capture compactly: WS frames fully, HTTP requests/responses trimmed.

usage: showcap.py CAP_JSON [--full] [--only ws|http] [--max N]"""
import json, sys

path = sys.argv[1]
full = "--full" in sys.argv
only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
mx = int(sys.argv[sys.argv.index("--max") + 1]) if "--max" in sys.argv else 1500
rows = json.load(open(path))
noise = ("gator.volces.com", "apmplus.volces.com", "/_next/static/", "text/x-component")
t0 = rows[0]["t"] if rows else 0
for r in rows:
    d = r.get("data")
    s = d if isinstance(d, str) else json.dumps(d, ensure_ascii=False)
    if any(n in s for n in noise) and r["kind"] in ("fetch", "fetch-resp"):
        continue
    is_ws = r["kind"] == "ws"
    if only == "ws" and not is_ws and not r["kind"].startswith("ws"):
        continue
    if only == "http" and (is_ws or r["kind"].startswith("ws")):
        continue
    dt = (r["t"] - t0) / 1000
    if not isinstance(d, str):
        # fetch entries: show without the bulky RSC headers
        d = dict(d)
        d["reqHeaders"] = [h for h in d.get("reqHeaders", []) if h[0] not in ("next-router-state-tree", "next-url", "rsc")]
        if "body" in d and not full:
            b = d["body"]
            if isinstance(b, str):
                d["body"] = b[:mx] + ("…" if len(b) > mx else "")
        s = json.dumps(d, ensure_ascii=False)
    elif not full:
        s = s[:mx] + ("…" if len(s) > mx else "")
    print(f"[{dt:7.2f}s] {r['dir']:4s} {r['kind']:10s} {s}")
