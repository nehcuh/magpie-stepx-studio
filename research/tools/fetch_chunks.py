#!/usr/bin/env python3
"""Enumerate chunk URLs from the webpack runtime's b.u map and download the missing ones.

usage: fetch_chunks.py RUNTIME_JS OUT_DIR ORIGIN
"""
import os, re, sys, urllib.request

runtime, out_dir, origin = sys.argv[1], sys.argv[2], sys.argv[3]
src = open(runtime, encoding="utf-8", errors="replace").read()
m = re.search(r'b\.u=e=>(.*?)b\.miniCssF', src, re.S)
if not m:
    sys.exit("b.u map not found")
body = m.group(1)
urls = set(re.findall(r'"(static/chunks/[^"]+)"', body))
names = dict(re.findall(r'(\d+):"([0-9a-f]{8})"', body))
hashes = dict(re.findall(r'(\d+):"([0-9a-f]{16})"', body))
for cid in hashes:
    urls.add(f"static/chunks/{names.get(cid, cid)}.{hashes[cid]}.js")
os.makedirs(out_dir, exist_ok=True)
ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
ok = fail = skip = 0
for u in sorted(urls):
    name = u.replace("static/chunks/", "").replace("/", "__")
    dest = os.path.join(out_dir, name)
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        skip += 1
        continue
    try:
        req = urllib.request.Request(origin + "/_next/" + u, headers={"User-Agent": ua})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
        open(dest, "wb").write(data)
        ok += 1
        print("ok  ", len(data), name)
    except Exception as e:
        fail += 1
        print("FAIL", name, e)
print(f"downloaded={ok} failed={fail} skipped={skip} total_urls={len(urls)}")
