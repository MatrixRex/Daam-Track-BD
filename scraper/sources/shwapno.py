"""Shwapno.com source (the JSON feed behind its category pages)."""
import json
import os
import re
from http.cookiejar import DefaultCookiePolicy

import requests

from matching.normalize import clean, parse_size

from .common import USER_AGENT, get_image_filename, polite_get

SCRAPER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATEGORIES_FILE = os.path.join(SCRAPER_DIR, "shwapno_categories.json")
CATEGORY_MAP_FILE = os.path.join(SCRAPER_DIR, "shwapno_category_map.json")

BASE_URL = "https://www.shwapno.com"
PRODUCTS_URL = BASE_URL + "/api/category/products"
REQUEST_DELAY = 1.0
UOM_PIECE = 10
UOM_WEIGHT = 20

_TRAILING_KG_RE = re.compile(r"[\s(\-]*(?:\bper\s*)?(?:(?<![\d.])1\s*)?(?<![a-z])kg\.?\s*\)?\s*$", re.I)


def new_session():
    session = requests.Session()
    # Never store cookies: every request gets the default price set.
    session.cookies.set_policy(DefaultCookiePolicy(allowed_domains=[]))
    session.headers.update({"User-Agent": USER_AGENT})
    return session


def load_category_map():
    if not os.path.exists(CATEGORY_MAP_FILE):
        return {}
    with open(CATEGORY_MAP_FILE, "r", encoding="utf-8") as f:
        return json.load(f)


def series_base_name(name):
    """Removes a trailing '(per) kg' from a loose item, leaving other weights alone."""
    match = _TRAILING_KG_RE.search(name)
    if not match:
        return name
    head = name[:match.start()].rstrip()
    if not head or head[-1].isdigit():
        return name
    return head


def crawl(categories):
    """Returns ({sku: (product, category_name)}, categories_ok)."""
    session = new_session()
    products = {}  # sku -> (category size, product, category name)
    categories_ok = 0

    for index, category in enumerate(categories):
        headers = {"Accept": "application/json", "Referer": f"{BASE_URL}/{category['slug']}"}
        page, count = 1, 0
        while True:
            response = polite_get(session, PRODUCTS_URL, delay=REQUEST_DELAY, headers=headers,
                                  params={"id": category["id"], "pageNumber": page})
            if response.status_code != 200:
                print(f"    [!] {category['slug']} page {page}: HTTP {response.status_code}", flush=True)
                break
            try:
                data = response.json()
                batch = data.get("products") or []
            except ValueError:
                print(f"    [!] {category['slug']} page {page}: not JSON", flush=True)
                break
            pagination = data.get("pagination") or data
            total = pagination.get("totalItems") or len(batch)
            for product in batch:
                sku = str(product.get("sku") or "").strip()
                if not sku:
                    continue
                # A product listed in several categories keeps the most specific one.
                if sku not in products or total < products[sku][0]:
                    products[sku] = (total, product, category["name"])
            count += len(batch)
            if not batch or not pagination.get("hasNextPage"):
                break
            page += 1
        if count:
            categories_ok += 1
        print(f"[{index+1}/{len(categories)}] {category['name']} -> {count} items", flush=True)

    return {sku: (p, name) for sku, (_, p, name) in products.items()}, categories_ok


def build_rows(products, today, registry, foreign_names, category_map):
    """Turns crawled products into price rows. Returns (rows, image_tasks, registry)."""
    registry = dict(registry)
    used = {entry["series"] for entry in registry.values()}
    rows, image_tasks = [], []
    skipped_uom = 0

    for sku in sorted(products):
        product, category = products[sku]
        raw_name = clean(product.get("name"))
        uom = product.get("uomType")
        price_info = product.get("price") or {}
        if uom == UOM_WEIGHT:
            price = price_info.get("unitPriceValue") or price_info.get("priceValue")
            unit = "1 kg"
            proposed = f"{series_base_name(raw_name)} 1 kg"
        elif uom == UOM_PIECE:
            price = price_info.get("priceValue")
            size = parse_size(raw_name)
            if size is None or size.approx:
                unit = "each"
            else:
                # Multipacks use the total so per-unit price maths stays right.
                unit = size.label if size.pack == 1 else _total_label(size)
            proposed = raw_name
        else:
            skipped_uom += 1
            continue

        price = float(price or 0)
        if not raw_name or price <= 0:
            continue

        entry = registry.get(sku)
        if entry:
            # The series name is fixed per SKU so renames never split its history.
            series = entry["series"]
        else:
            series = proposed
            if series in foreign_names or series in used:
                series = f"{proposed} (Shwapno)"
            if series in foreign_names or series in used:
                series = f"{proposed} (Shwapno {sku})"
            used.add(series)

        registry[sku] = {
            "series": series,
            "id": product.get("id"),
            "seName": product.get("seName"),
            "uom": uom,
            "firstSeen": entry["firstSeen"] if entry else today,
            "lastSeen": today,
            "lastRawName": raw_name,
            "category": category,
        }

        image = get_image_filename(series)
        picture = product.get("picture") or {}
        image_url = ((picture.get("smallDeviceUrl") or {}).get("imageUrl"))
        # Products without a photo all share one placeholder; skip it so the app
        # shows its own fallback (or catalog.py borrows a matching photo)
        if image_url and not image_url.endswith("/default-product.webp"):
            image_tasks.append((image_url, image))

        rows.append({
            "date": today,
            "name": series,
            "price": price,
            "unit": unit,
            "category": category_map.get(category, category),
            "image": image,
        })

    if skipped_uom:
        print(f"Skipped {skipped_uom} products with an unknown uomType.")
    return rows, image_tasks, registry


def _total_label(size):
    from matching.normalize import format_quantity
    return format_quantity(size.dim, size.qty * size.pack)


def fetch(today, registry, foreign_names):
    """Returns (rows, image_tasks, stats, registry)."""
    with open(CATEGORIES_FILE, "r", encoding="utf-8") as f:
        categories = json.load(f)
    products, categories_ok = crawl(categories)
    rows, image_tasks, registry = build_rows(products, today, registry, foreign_names, load_category_map())
    stats = {"items": len(rows), "categories_ok": categories_ok, "categories_total": len(categories)}
    return rows, image_tasks, stats, registry
