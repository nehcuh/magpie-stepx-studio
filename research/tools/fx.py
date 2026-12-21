#!/usr/bin/env python3
"""Pretty-print an `orca <action> --json` result from stdin: effects and page lines."""
import json, sys

raw = sys.stdin.read()
try:
    d = json.loads(raw)
except Exception:
    print(raw[:4000])
    sys.exit(0)
print("ok:", d.get("ok"), " error:", json.dumps(d.get("error"), ensure_ascii=False) if d.get("error") else None)
r = d.get("result", {})
if isinstance(r, dict):
    for k, v in r.items():
        if k == "effects":
            for e in v if isinstance(v, list) else [v]:
                if isinstance(e, dict):
                    p = e.pop("page", None) if "page" in e and not isinstance(e.get("page"), str) else None
                    print("  effect:", json.dumps(e, ensure_ascii=False)[:1500])
                    if isinstance(p, list):
                        for line in p[:80]:
                            print("      ", line)
                else:
                    print("  effect:", str(e)[:1500])
        else:
            s = json.dumps(v, ensure_ascii=False)
            print(f"  {k}: {s[:3000]}")
