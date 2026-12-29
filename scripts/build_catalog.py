#!/usr/bin/env python3
"""Build the slim runtime catalogue used by the site / Cloudflare Pages Functions.

`data/movies.json` keeps the full merged database (including every resource
variant).  The original ltxlib.dpdns.org frontend only needs one canonical
item shape, so this script trims fields the modern frontend never reads and
keeps `resources` only for titles that actually have more than one resource.
The result (`data/catalog.json`) is what the SSR pages and `/api/items*`
endpoints serve.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "data" / "movies.json"
DST = ROOT / "data" / "catalog.json"

# Hosts the browser can load directly (same as the original site's SSR output).
DIRECT_IMAGE_HOSTS = {
    "c0.jdbstatic.com",
    "c1.jdbstatic.com",
    "c2.jdbstatic.com",
    "c3.jdbstatic.com",
    "c4.jdbstatic.com",
    "c5.jdbstatic.com",
    "pics.dmm.co.jp",
}


def direct_image(url: str) -> str:
    """Unwrap our /api/img proxy URL for hosts that allow direct hotlinking."""
    if not isinstance(url, str) or not url.startswith("/api/img?"):
        return url
    target = parse_qs(urlparse(url).query).get("u", [""])[0]
    if target and urlparse(target).hostname in DIRECT_IMAGE_HOSTS:
        return target
    return url

ITEM_FIELDS = (
    "code",
    "title",
    "title_zh",
    "actors",
    "date",
    "maker",
    "cover",
    "url",
    "score",
    "votes",
    "pending",
    "shot",
    "missing",
    "waiting",
    "added_at",
    "director",
    "genres",
    "subtitle",
    "link",
    "linkPending",
    "linkType",
    "size",
    "rawScore",
    "comments",
    "people",
    "likers",
    "lists",
    "series",
)


def slim_item(item: dict) -> dict:
    out = {k: item[k] for k in ITEM_FIELDS if k in item}
    if "cover" in out:
        out["cover"] = direct_image(out["cover"])
    if "shot" in out:
        out["shot"] = direct_image(out["shot"])

    resources = item.get("resources") or []
    if len(resources) > 1:
        out["resources"] = [
            {k: r[k] for k in ("id", "name", "link", "type", "size", "pending", "added_at") if k in r}
            for r in resources
        ]
    elif len(resources) == 1 and not out.get("link"):
        # Single resource hidden behind `resources` -> collapse to `link`.
        r = resources[0]
        out["link"] = r.get("link", "")
        out["linkType"] = r.get("type") or out.get("linkType")
        out["size"] = r.get("size") or out.get("size", 0)
        if r.get("pending"):
            out["linkPending"] = True

    return out


def main() -> None:
    if not SRC.exists():
        sys.exit(f"missing {SRC}")
    raw = json.loads(SRC.read_text(encoding="utf-8"))
    items = raw.get("items") or []
    out = {
        "avatars": {k: direct_image(v) for k, v in (raw.get("avatars") or {}).items()},
        "buzz": raw.get("buzz") or {},
        "genres": raw.get("genres") or {},
        "nyaa": raw.get("nyaa"),
        "updated_at": raw.get("updated_at"),
        "actorTotals": raw.get("actorTotals") or raw.get("actors") or [],
        "actors": raw.get("actors") or raw.get("actorTotals") or [],
        "genreTotals": raw.get("genreTotals") or [],
        "items": [slim_item(it) for it in items],
    }
    DST.write_text(
        json.dumps(out, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"catalog: {len(out['items'])} items -> {DST} ({DST.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
