#!/usr/bin/env python3
"""Regenerate src/dashboard.ts from public/index.html (embedded fallback).
Workers Static Assets (ASSETS binding) takes precedence when bound.
Usage: python3 scripts/embed-dashboard.py
"""
import json, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
with open(os.path.join(ROOT, "public/index.html"), encoding="utf-8") as f:
    html = f.read()
out = (
    "// Auto-generated from public/index.html — embedded dashboard fallback.\n"
    "// Kept in sync by hand: regenerate with `python3 scripts/embed-dashboard.py` if index.html changes.\n"
    "// Workers Static Assets (ASSETS binding) takes precedence when bound.\n"
    f"export const DASHBOARD_HTML: string = {json.dumps(html, ensure_ascii=False)};\n"
)
with open(os.path.join(ROOT, "src/dashboard.ts"), "w", encoding="utf-8") as f:
    f.write(out)
print(f"src/dashboard.ts regenerated ({len(html)} bytes of HTML)")
