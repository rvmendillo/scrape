#!/usr/bin/env python3
"""Repack a ReyScrape IPA with the web engine and sample pages from app/.

Usage: python3 -I tools/build_ipa.py INPUT.ipa OUTPUT.ipa [--version 3.3 --build 330]

The native binary is copied unchanged. The output is unsigned, like the input:
sign it (AltStore, Sideloadly, Xcode or your own certificate) before installing.
"""
import argparse
import pathlib
import plistlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
WEB_FILES = ["scraper.js", "catalog.html", "quotes.html", "table.html"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--version", default="3.3")
    parser.add_argument("--build", default="330")
    args = parser.parse_args()

    source = zipfile.ZipFile(args.input)
    apps = {name.split("/")[1] for name in source.namelist()
            if name.startswith("Payload/") and name.count("/") >= 2 and name.split("/")[1].endswith(".app")}
    if len(apps) != 1:
        sys.exit(f"expected one Payload/*.app in {args.input}, found {sorted(apps)}")
    app = "Payload/" + apps.pop() + "/"

    replaced = set()
    with zipfile.ZipFile(args.output, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            data = source.read(info)
            relative = info.filename[len(app):] if info.filename.startswith(app) else None
            if relative in WEB_FILES:
                data = (ROOT / "app" / relative).read_bytes()
                replaced.add(relative)
            elif relative == "Info.plist":
                fmt = plistlib.FMT_BINARY if data.startswith(b"bplist") else plistlib.FMT_XML
                plist = plistlib.loads(data)
                plist["CFBundleShortVersionString"] = args.version
                plist["CFBundleVersion"] = args.build
                data = plistlib.dumps(plist, fmt=fmt, sort_keys=False)
            # Keep Unix modes (the executable bit on the binary matters).
            clone = zipfile.ZipInfo(info.filename, date_time=info.date_time)
            clone.external_attr = info.external_attr
            clone.create_system = info.create_system
            clone.compress_type = zipfile.ZIP_STORED if info.is_dir() else zipfile.ZIP_DEFLATED
            target.writestr(clone, data)
    missing = set(WEB_FILES) - replaced
    if missing:
        sys.exit(f"bundle is missing {sorted(missing)}; nothing to replace")
    print(f"wrote {args.output}: {app} {args.version} ({args.build}), replaced {sorted(replaced)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
