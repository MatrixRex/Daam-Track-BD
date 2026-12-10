"""Discovers Shwapno category ids and writes shwapno_categories.json. Run manually."""
import json
import os
import re
import sys

from sources.common import polite_get
from sources.shwapno import BASE_URL, CATEGORIES_FILE, new_session

SITEMAP_URL = BASE_URL + "/sitemap-categories.xml"
# The category id sits in the page's embedded (escaped) JSON.
CATALOG_RE = re.compile(r'catalogId\\":\\"([0-9a-f]{24})\\",\\"catalogName\\":\\"(.*?)\\"')


def decode(name):
    try:
        return json.loads(f'"{name}"').replace("\\u0026", "&").strip()
    except ValueError:
        return name.replace("\\u0026", "&").strip()


def main():
    session = new_session()
    sitemap = polite_get(session, SITEMAP_URL)
    sitemap.raise_for_status()
    urls = re.findall(r"<loc>\s*(.*?)\s*</loc>", sitemap.text)
    print(f"{len(urls)} category URLs in sitemap")

    categories, seen = [], set()
    for index, url in enumerate(urls):
        slug = url.rstrip("/").split("/")[-1]
        response = polite_get(session, f"{BASE_URL}/{slug}")
        response.encoding = "utf-8"
        match = CATALOG_RE.search(response.text) if response.status_code == 200 else None
        if not match:
            print(f"[{index+1}/{len(urls)}] {slug}: no category id", flush=True)
            continue
        category_id, name = match.group(1), decode(match.group(2))
        if category_id in seen:
            continue
        seen.add(category_id)
        categories.append({"slug": slug, "id": category_id, "name": name})
        print(f"[{index+1}/{len(urls)}] {slug}: {name}", flush=True)

    if not categories:
        sys.exit("No categories found; leaving the existing file untouched.")
    with open(CATEGORIES_FILE, "w", encoding="utf-8", newline="\n") as f:
        json.dump(categories, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Wrote {len(categories)} categories to {os.path.basename(CATEGORIES_FILE)}")


if __name__ == "__main__":
    main()
