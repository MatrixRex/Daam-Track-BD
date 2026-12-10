"""Chaldal.com source (catalog search API)."""
import json
import os
import time

from .common import SourceFailed, create_http_session, get_image_filename

SCRAPER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATEGORIES_FILE = os.path.join(SCRAPER_DIR, "categories.json")

# Give up early when the API is down instead of timing out on every category.
MAX_CONSECUTIVE_FAILURES = 15

# API Constants
API_ENDPOINT = "https://catalog.chaldal.com/searchOld"
API_KEY = "e964fc2d51064efa97e94db7c64bf3d044279d4ed0ad4bdd9dce89fecc9156f0"

HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/plain, */*",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Origin": "https://chaldal.com",
    "Referer": "https://chaldal.com/"
}

def load_categories():
    if os.path.exists(CATEGORIES_FILE):
        try:
            with open(CATEGORIES_FILE, "r", encoding="utf-8") as f:
                categories = json.load(f)
            print(f"Loaded {len(categories)} categories from {CATEGORIES_FILE}")
            if categories:
                return categories
        except Exception as e:
            print(f"Error reading categories file: {e}")

    print("Warning: Using default fallback categories.")
    return [
        {"id": 11, "category": "Fresh Fruits", "url": "https://chaldal.com/fresh-fruit"},
        {"id": 12, "category": "Fresh Vegetables", "url": "https://chaldal.com/fresh-vegetable"},
        {"id": 80, "category": "Rice", "url": "https://chaldal.com/rices"},
        {"id": 108, "category": "Oil", "url": "https://chaldal.com/oil"},
        {"id": 107, "category": "Spices", "url": "https://chaldal.com/spices"},
        {"id": 198, "category": "Dal or Lentil", "url": "https://chaldal.com/dal-or-lentil"},
        {"id": 1696, "category": "Meat", "url": "https://chaldal.com/meat-new"},
        {"id": 1593, "category": "Chicken & Poultry", "url": "https://chaldal.com/chicken-poultry"},
        {"id": 1235, "category": "Frozen Fish", "url": "https://chaldal.com/frozen-fish"},
        {"id": 111, "category": "Salt & Sugar", "url": "https://chaldal.com/salt-sugar"}
    ]

def fetch_category_products(session, category_id, page_size=500):
    """Fetches all product items for a category ID. Returns None if the request failed."""
    payload = {
        "apiKey": API_KEY,
        "storeId": 1,
        "warehouseId": 8,
        "pageSize": page_size,
        "currentPageIndex": 0,
        "metropolitanAreaId": 1,
        "query": "",
        "productVariantId": -1,
        "bundleId": {"case": "None"},
        "canSeeOutOfStock": "false",
        "filters": [f"categories={category_id}"],
        "maxOutOfStockCount": {"case": "Some", "fields": [5]},
        "shouldShowAlternateProductsForAllOutOfStock": {"case": "Some", "fields": [True]},
        "customerGuid": {"case": "None"}
    }

    try:
        response = session.post(API_ENDPOINT, json=payload, headers=HEADERS, timeout=15)
        if response.status_code == 200:
            data = response.json()
            hits = data.get("hits", [])
            total_hits = data.get("nbHits", len(hits))
            
            # If total_hits exceeds page_size, fetch remaining pages
            all_hits = list(hits)
            current_page = 0
            while len(all_hits) < total_hits and len(hits) == page_size:
                current_page += 1
                payload["currentPageIndex"] = current_page
                p_resp = session.post(API_ENDPOINT, json=payload, headers=HEADERS, timeout=15)
                if p_resp.status_code == 200:
                    hits = p_resp.json().get("hits", [])
                    if not hits:
                        break
                    all_hits.extend(hits)
                else:
                    break

            return all_hits
        else:
            print(f"    [!] Category {category_id} returned HTTP {response.status_code}: {response.text[:100]}", flush=True)
            return None
    except Exception as e:
        print(f"    [!] Error requesting category {category_id}: {e}", flush=True)
        return None

def fetch(today):
    """Returns (rows, image_tasks, stats)."""
    categories = load_categories()
    total_cats = len(categories)
    categories_with_data = 0
    failures_in_a_row = 0
    scraped_data = []
    image_download_tasks = []
    session = create_http_session()

    for index, entry in enumerate(categories):
        cat_name = entry.get("category", "Unknown")
        cat_id = entry.get("id")

        # Extract ID from URL if id field is missing
        if not cat_id and "url" in entry:
            url_part = entry["url"].rstrip("/").split("/")[-1]
            if url_part.isdigit():
                cat_id = int(url_part)

        if not cat_id:
            print(f"[{index+1}/{total_cats}] Skipping {cat_name}: No valid category ID.")
            continue

        products = fetch_category_products(session, cat_id)
        time.sleep(0.3) # Polite delay to avoid WAF rate-limiting
        if products is None:
            failures_in_a_row += 1
            if failures_in_a_row >= MAX_CONSECUTIVE_FAILURES:
                raise SourceFailed(f"Chaldal API failed {failures_in_a_row} categories in a row")
            continue
        failures_in_a_row = 0
        count_for_page = 0

        for product in products:
            try:
                name = (product.get("name") or product.get("nameWithoutSubText") or "").strip()
                price = float(product.get("price") or product.get("discountedPrice") or product.get("mrp") or 0)
                unit = (product.get("subText") or "N/A").strip()

                if not name or price <= 0:
                    continue

                # Composition logic for display name
                display_name = name
                if unit and unit != "N/A" and unit.lower() not in name.lower():
                    display_name = f"{name} {unit}"

                # Image extraction
                pictures = product.get("picturesUrls") or product.get("pictureUrls") or []
                img_url = pictures[0] if pictures else None
                img_filename = get_image_filename(display_name)

                if img_url:
                    image_download_tasks.append((img_url, img_filename))

                scraped_data.append({
                    "date": today,
                    "name": display_name,
                    "price": price,
                    "unit": unit,
                    "category": cat_name,
                    "image": img_filename
                })
                count_for_page += 1
            except Exception:
                continue

        if count_for_page > 0:
            categories_with_data += 1
        print(f"[{index+1}/{total_cats}] {cat_name} (ID: {cat_id}) -> {count_for_page} items")

    stats = {"items": len(scraped_data), "categories_ok": categories_with_data, "categories_total": total_cats}
    return scraped_data, image_download_tasks, stats
