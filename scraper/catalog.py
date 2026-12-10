"""Rebuilds the derived index files from the price history.

  meta.json              flat list of series (the format released frontends read)
  catalog.json           product -> size variants -> one series per store
  match_candidates.json  near-matches across stores, for manual review

Merging lives only in these derived files and matching/overrides.json; history is
never rewritten, so a wrong merge is fixed by editing the overrides and rebuilding.
"""
import argparse
import datetime
import glob
import hashlib
import json
import math
import os
from collections import defaultdict

import pandas as pd

from matching.normalize import (OVERRIDES_PATH, display_name, first_token, load_overrides, make_size, parse_size,
                                product_key, format_quantity)
from sources.shwapno import UOM_WEIGHT, load_category_map

SOURCE_LABELS = {"chaldal": "Chaldal", "shwapno": "Shwapno"}
STALE_PRICE_DAYS = 14    # no price in the whole store changed for this long
STALE_SCRAPE_DAYS = 3    # no successful scrape for this long
STALE_SERIES_DAYS = 7    # one series is this far behind the newest data
CANDIDATE_LIMIT = 500


def read_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path, data, indent=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=indent, separators=None if indent else (",", ":"))


def read_prices(data_dir):
    paths = sorted(glob.glob(os.path.join(data_dir, "prices", "year=*", "data.parquet")))
    if not paths:
        raise FileNotFoundError(f"No price files under {data_dir}")
    return pd.concat([pd.read_parquet(p) for p in paths], ignore_index=True)


def write_meta(data_dir, prices):
    meta_df = prices.sort_values('date').drop_duplicates('name', keep='last')
    meta_df = meta_df[['name', 'category', 'unit', 'image', 'price']]
    meta_df.to_json(os.path.join(data_dir, "meta.json"), orient='records', force_ascii=False)
    return len(meta_df)


def _day(value):
    return datetime.date.fromisoformat(value[:10])


def build_series(prices, registry):
    """{name: {source, firstDate, lastDate, price, unit, category, image}}"""
    shwapno = {entry["series"]: entry for entry in registry.values()}
    df = prices.assign(date=prices['date'].astype(str).str[:10]).sort_values(['name', 'date'], kind='stable')
    first = df.groupby('name')['date'].first()
    last = df.drop_duplicates('name', keep='last')
    series = {}
    for row in last.itertuples(index=False):
        entry = shwapno.get(row.name)
        series[row.name] = {
            "source": "shwapno" if entry else "chaldal",
            "uom": entry.get("uom") if entry else None,
            "firstDate": first[row.name],
            "lastDate": row.date,
            "price": float(row.price),
            "unit": str(row.unit or ""),
            "category": row.category,
            "image": row.image,
        }
    return series, df


def source_health(df, series, status, today):
    source_of = df['name'].map({name: s["source"] for name, s in series.items()})
    previous = df.groupby('name')['price'].shift()
    gap = pd.to_datetime(df['date']) - pd.to_datetime(df.groupby('name')['date'].shift())
    # A listing that reappears months later at a new price says nothing about whether
    # the store is updating prices now, so only compare observations close together.
    changed = previous.notna() & (df['price'] != previous) & (gap.dt.days <= STALE_PRICE_DAYS)
    health = {}
    for source, label in SOURCE_LABELS.items():
        mine = source_of == source
        if not mine.any():
            continue
        dates = df.loc[mine, 'date']
        changes = df.loc[mine & changed, 'date']
        last_change = changes.max() if len(changes) else dates.min()
        last_success = (status.get(source) or {}).get("lastSuccess") or dates.max()
        stale = ((_day(today) - _day(last_change)).days > STALE_PRICE_DAYS
                 or (_day(today) - _day(last_success)).days > STALE_SCRAPE_DAYS)
        health[source] = {
            "label": label,
            "lastSuccess": last_success[:10],
            "lastPriceChange": last_change,
            "staleSince": (_day(last_change) + datetime.timedelta(days=1)).isoformat() if stale else None,
        }
    return health


def describe(name, info, overrides):
    """Size and identity of one series."""
    tokens, qualifiers, promo = product_key(name, overrides)
    if info["source"] == "shwapno":
        # Loose goods are priced per kg whatever their name says.
        size = make_size("mass", 1000) if info["uom"] == UOM_WEIGHT else parse_size(name)
    else:
        size = parse_size(info["unit"])
    standalone = promo or size is None or size.approx or not tokens
    return {"tokens": tokens, "qualifiers": qualifiers, "size": size, "standalone": standalone}


def _variant_key(d):
    s = d["size"]
    return (s.dim, s.qty, s.pack, tuple(sorted(d["qualifiers"])))


def group(series, described, overrides):
    """Returns a list of products, each a list of variants, each a list of series names."""
    by_tokens = defaultdict(list)
    products = []
    # Oldest series first, so the longest history leads each variant.
    for name in sorted(series, key=lambda n: (series[n]["firstDate"], series[n]["source"], n)):
        if described[name]["standalone"]:
            products.append({"id_seed": name, "variants": [[name]]})
        else:
            by_tokens[described[name]["tokens"]].append(name)

    for tokens, names in by_tokens.items():
        by_variant = defaultdict(list)
        for name in names:
            by_variant[_variant_key(described[name])].append(name)
        variants = []
        for members in by_variant.values():
            sources = [series[n]["source"] for n in members]
            if len(sources) != len(set(sources)):
                # Two listings from one store look identical: we cannot tell which one
                # the other store matches, so merge nothing.
                variants.extend([n] for n in members)
            else:
                variants.append(members)
        products.append({"id_seed": " ".join(sorted(tokens)), "variants": variants})

    return apply_overrides(products, series, described, overrides)


def apply_overrides(products, series, described, overrides):
    def locate(name):
        for product in products:
            for variant in product["variants"]:
                if name in variant:
                    return product, variant
        return None, None

    def detach(name):
        product, variant = locate(name)
        variant.remove(name)
        if not variant:
            product["variants"].remove(variant)
        if not product["variants"]:
            products.remove(product)
        return product

    for name in overrides["split"]:
        if name in series:
            detach(name)
            products.append({"id_seed": name, "variants": [[name]]})

    for pair in overrides["never_merge"]:
        if len(pair) != 2 or any(n not in series for n in pair):
            continue
        a, b = pair
        product, variant = locate(a)
        if b in variant:
            variant.remove(b)
            product["variants"].append([b])

    for names in overrides["merge_products"]:
        names = [n for n in names if n in series]
        if len(names) < 2:
            continue
        target, _ = locate(names[0])
        for name in names[1:]:
            other, _ = locate(name)
            if other is not target:
                target["variants"].extend(other["variants"])
                products.remove(other)

    for names in overrides["merge_variants"]:
        names = [n for n in names if n in series]
        if len(names) < 2:
            continue
        sizes = {(s.dim, s.qty * s.pack) if s else None for s in (described[n]["size"] for n in names)}
        if len(sizes) > 1:
            print(f"[!] Override merge_variants rejected, sizes differ: {names}")
            continue
        target, variant = locate(names[0])
        for name in names[1:]:
            if name in variant:
                continue
            product, other = locate(name)
            if product is not target:
                # Bring the rest of that product's sizes along.
                target["variants"].extend(product["variants"])
                products.remove(product)
            variant.extend(other)
            target["variants"].remove(other)
    return products


def series_is_stale(info, health, newest):
    return (health.get(info["source"], {}).get("staleSince") is not None
            or (_day(newest) - _day(info["lastDate"])).days > STALE_SERIES_DAYS)


def current_price(names, series, health, newest):
    """Cheapest price among current series; if all are stale, cheapest of the most recent."""
    infos = [series[n] for n in names]
    pool = [i for i in infos if not series_is_stale(i, health, newest)]
    if not pool:
        latest = max(i["lastDate"] for i in infos)
        pool = [i for i in infos if i["lastDate"] == latest]
    return min(pool, key=lambda i: i["price"])["price"]


def _distance_from_one_unit(variant):
    if not variant["qty"]:
        return float("inf")
    base = variant["qty"] * variant["pack"]
    if variant["dim"] in ("mass", "volume"):
        base /= 1000
    return abs(math.log(base))


def choose_default(variants, series, health, newest):
    def rank(v):
        infos = [series[s["name"]] for s in v["series"]]
        return (
            all(series_is_stale(i, health, newest) for i in infos),
            -_day(max(i["lastDate"] for i in infos)).toordinal(),
            _distance_from_one_unit(v),
            -len(infos),
        )
    return min(variants, key=rank)


def build_products(products, series, described, health, overrides, category_map, newest):
    used_names = set(series)  # a generated variant name must never shadow a real series
    used_ids = set()
    result = []
    for product in sorted(products, key=lambda p: p["id_seed"]):
        members = [n for v in product["variants"] for n in v]
        chaldal = [n for n in members if series[n]["source"] == "chaldal"]
        lead = max(chaldal or members, key=lambda n: (series[n]["lastDate"], -len(n)))
        standalone = len(members) == 1 and described[lead]["standalone"]
        product_name = lead.replace(" (Shwapno)", "") if standalone else display_name(lead, overrides)

        variants = []
        for names in product["variants"]:
            own_chaldal = [n for n in names if series[n]["source"] == "chaldal"]
            first = own_chaldal[0] if own_chaldal else names[0]
            d, info = described[first], series[first]
            size = d["size"] if not (d["size"] and d["size"].approx) else None
            label = size.label if size else info["unit"]
            if size and d["qualifiers"]:
                label = f"{label} ({', '.join(sorted(d['qualifiers']))})"
            if own_chaldal:
                unit = info["unit"]
            elif size:
                unit = format_quantity(size.dim, size.qty * size.pack)
            else:
                unit = info["unit"]
            variants.append({
                "names": names,
                "own_chaldal": own_chaldal,
                "label": label,
                "unit": unit,
                "dim": size.dim if size else None,
                "qty": size.qty if size else None,
                "pack": size.pack if size else 1,
            })

        # Listings that could not be told apart are labelled with their full name.
        label_count = defaultdict(int)
        for v in variants:
            label_count[v["label"]] += 1

        out = []
        for v in sorted(variants, key=lambda v: (v["dim"] or "~", (v["qty"] or 0) * v["pack"], v["names"])):
            names = v["names"]
            if len(v["own_chaldal"]) == 1:
                name = v["own_chaldal"][0]
            elif standalone:
                name = names[0]
            else:
                base = f"{product_name} {v['label']}"
                name, n = base, 2
                while name in used_names and not (len(names) == 1 and names[0] == name):
                    name, n = f"{base} · {n}", n + 1
            used_names.add(name)
            out.append({
                "id": hashlib.md5(name.encode("utf-8")).hexdigest()[:12],
                "name": name,
                "label": names[0] if label_count[v["label"]] > 1 else v["label"],
                "unit": v["unit"],
                "dim": v["dim"],
                "qty": v["qty"],
                "pack": v["pack"],
                "price": current_price(names, series, health, newest),
                "default": False,
                "series": [{key: (n if key == "name" else series[n][key])
                            for key in ("name", "source", "firstDate", "lastDate", "price")}
                           for n in sorted(names, key=lambda n: (series[n]["firstDate"], series[n]["source"], n))],
            })
        choose_default(out, series, health, newest)["default"] = True

        category = series[lead]["category"]
        if not chaldal:
            category = category_map.get(category, category)
        product_id = hashlib.md5(product["id_seed"].encode("utf-8")).hexdigest()[:12]
        while product_id in used_ids:
            product_id = hashlib.md5(product_id.encode()).hexdigest()[:12]
        used_ids.add(product_id)
        result.append({
            "id": product_id,
            "name": product_name,
            "category": category,
            "image": series[lead]["image"],
            "variants": out,
        })
    return sorted(result, key=lambda p: p["name"].lower())


def borrow_images(products, series, described, image_dir):
    """Give a product without a photo one from its other listings, or from a
    Chaldal listing with exactly the same words (size and offer text aside)."""
    if not os.path.isdir(image_dir):
        return 0
    files = set(os.listdir(image_dir))
    donors = {}
    for name in sorted(series):
        info = series[name]
        if info["source"] == "chaldal" and info["image"] in files and described[name]["tokens"]:
            donors.setdefault(described[name]["tokens"], info["image"])

    borrowed = 0
    for product in products:
        if product["image"] in files:
            continue
        names = [s["name"] for v in product["variants"] for s in v["series"]]
        image = next((series[n]["image"] for n in names if series[n]["image"] in files), None)
        image = image or next((donors[described[n]["tokens"]] for n in names
                               if described[n]["tokens"] in donors), None)
        if image:
            product["image"] = image
            borrowed += 1
    return borrowed


def match_candidates(products, series, described, overrides):
    """Same size, same first word, mostly the same words, but not merged automatically."""
    merged = {}
    for p_index, product in enumerate(products):
        for v_index, variant in enumerate(product["variants"]):
            for s in variant["series"]:
                merged[s["name"]] = (p_index, v_index)
    buckets = defaultdict(list)
    for name, info in series.items():
        d = described[name]
        if info["source"] == "chaldal" and d["size"] and not d["size"].approx:
            buckets[(first_token(name, overrides), d["size"].dim, d["size"].qty * d["size"].pack)].append(name)
    pairs = []
    for name, info in series.items():
        d = described[name]
        if info["source"] != "shwapno" or not d["size"] or d["size"].approx:
            continue
        for other in buckets.get((first_token(name, overrides), d["size"].dim, d["size"].qty * d["size"].pack), []):
            if merged[other] == merged[name]:
                continue
            a, b = d["tokens"], described[other]["tokens"]
            score = len(a & b) / len(a | b) if a | b else 0
            if score >= 0.75:
                pairs.append({"chaldal": other, "shwapno": name, "score": round(score, 2)})
    pairs.sort(key=lambda p: (-p["score"], p["chaldal"], p["shwapno"]))
    return pairs[:CANDIDATE_LIMIT]


def _number(price):
    return int(price) if price == int(price) else price


def compact(products, newest):
    """The on-disk form of the catalog: only what the app reads, with repeats left out.
    src/utils/catalog.js (expandCatalog) restores the omitted values.

    variant: name (if not the product name), unit, label (if not the unit),
             price (if several series), default (if not the first variant)
    series:  [source, price, name (0 = variant name), lastDate (only if older than latestDate)]
    """
    result = []
    for product in products:
        variants = []
        for index, v in enumerate(product["variants"]):
            rows = []
            for s in v["series"]:
                row = [s["source"], _number(s["price"]), 0 if s["name"] == v["name"] else s["name"]]
                if s["lastDate"] != newest:
                    row.append(s["lastDate"])
                elif row[-1] == 0:
                    row.pop()
                rows.append(row)
            out = {"unit": v["unit"], "series": rows}
            if v["name"] != product["name"]:
                out["name"] = v["name"]
            if v["label"] != v["unit"]:
                out["label"] = v["label"]
            if len(rows) > 1:
                out["price"] = _number(v["price"])
            if v["default"] and index:
                out["default"] = True
            variants.append(out)
        result.append({"name": product["name"], "category": product["category"],
                       "image": product["image"], "variants": variants})
    return result


def build(data_dir, today=None, overrides_path=OVERRIDES_PATH):
    today = today or datetime.date.today().isoformat()
    overrides = load_overrides(overrides_path)
    prices = read_prices(data_dir)
    meta_count = write_meta(data_dir, prices)

    registry = read_json(os.path.join(data_dir, "sources", "shwapno_registry.json"), {})
    status = read_json(os.path.join(data_dir, "source_status.json"), {})
    series, df = build_series(prices, registry)
    health = source_health(df, series, status, today)
    newest = max(s["lastDate"] for s in series.values())
    described = {name: describe(name, info, overrides) for name, info in series.items()}
    category_map = load_category_map()
    grouped = group(series, described, overrides)
    products = build_products(grouped, series, described, health, overrides, category_map, newest)
    image_dir = os.path.join(os.path.dirname(os.path.abspath(data_dir)), "images")
    borrowed = borrow_images(products, series, described, image_dir)
    print(f"Borrowed photos for {borrowed} products without one.")

    write_json(os.path.join(data_dir, "catalog.json"), {
        "version": 2,
        "latestDate": newest,
        "sources": health,
        "products": compact(products, newest),
    })
    candidates = match_candidates(products, series, described, overrides)
    write_json(os.path.join(data_dir, "match_candidates.json"), candidates, indent=1)

    variants = [v for p in products for v in p["variants"]]
    summary = {
        "series": meta_count,
        "products": len(products),
        "variants": len(variants),
        "crossStoreVariants": sum(1 for v in variants if len({s["source"] for s in v["series"]}) > 1),
        "crossStoreProducts": sum(
            1 for p in products if len({s["source"] for v in p["variants"] for s in v["series"]}) > 1),
        "multiSizeProducts": sum(1 for p in products if len(p["variants"]) > 1),
        "candidates": len(candidates),
    }
    print(f"Catalog built: {summary}")
    for source, h in health.items():
        print(f"  {source}: last success {h['lastSuccess']}, last price change {h['lastPriceChange']}, "
              f"stale since {h['staleSince']}")
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Rebuild meta.json and catalog.json")
    parser.add_argument("--data-dir", default=os.path.join("public", "data"))
    args = parser.parse_args()
    build(args.data_dir)
