#!/usr/bin/env python3
"""Pull window.__cap from a browser page through `orca eval` and save it as JSON.

usage: pullcap.py PAGE_ID OUT_JSON
"""
import json, subprocess, sys

ORCA = "/Applications/Orca.app/Contents/Resources/bin/orca"
page, out = sys.argv[1], sys.argv[2]
expr = "JSON.stringify(window.__cap || [])"
res = subprocess.run([ORCA, "eval", "--page", page, "--expression", expr, "--json"], capture_output=True, text=True)
d = json.loads(res.stdout)
rows = json.loads(d["result"]["result"])
json.dump(rows, open(out, "w"), ensure_ascii=False, indent=0)
noise = ("gator.volces.com", "apmplus.volces.com", "/_next/static/")
kept = [r for r in rows if not any(n in json.dumps(r.get("data"), ensure_ascii=False) for n in noise)]
print(f"saved {len(rows)} entries ({sum(len(json.dumps(r, ensure_ascii=False)) for r in rows)} bytes) to {out}; {len(kept)} non-noise")
