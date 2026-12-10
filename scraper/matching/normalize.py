"""Parses pack sizes and builds the product identity key used for cross-store merging.

The rules are deliberately strict: a wrong merge is worse than a missed one.
"""
import json
import os
import re
from dataclasses import dataclass

OVERRIDES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "overrides.json")

# unit word -> (dimension, factor to g / ml / pcs)
UNITS = {
    "kg": ("mass", 1000), "kgs": ("mass", 1000),
    "g": ("mass", 1), "gm": ("mass", 1), "gms": ("mass", 1), "gram": ("mass", 1), "grams": ("mass", 1),
    "ml": ("volume", 1),
    "l": ("volume", 1000), "ltr": ("volume", 1000), "litre": ("volume", 1000), "litres": ("volume", 1000),
    "liter": ("volume", 1000), "liters": ("volume", 1000),
    "pc": ("count", 1), "pcs": ("count", 1), "piece": ("count", 1), "pieces": ("count", 1),
    "dozen": ("count", 12),
}
_UNIT = "(?:" + "|".join(sorted(UNITS, key=len, reverse=True)) + r")(?![a-z])\.?"
_NUM = r"\d+(?:\.\d+)?"
# "(±)124" between the number and the unit, e.g. "496(±)124gm"
_INNER_TOL = rf"(?:\(\s*±\s*\)\s*{_NUM})?"

SIZE_RE = re.compile(rf"(?<![\d.])({_NUM})\s*{_INNER_TOL}\s*({_UNIT})", re.I)
MULTI_RE = re.compile(rf"(?<![\d.])(\d+)\s*[x×*]\s*({_NUM})\s*({_UNIT})", re.I)
MULTI_REVERSED_RE = re.compile(rf"(?<![\d.])({_NUM})\s*({_UNIT})\s*[x×*]\s*(\d+)(?![\d.a-z])", re.I)
TOLERANCE_RE = re.compile(rf"\(?\s*±\s*{_NUM}\s*(?:{_UNIT})?\s*\)?", re.I)
APPROX_RE = re.compile(rf"(?<![\d.]){_NUM}\s*(?:kg|gm|g|ml)\s*\+(?:\s*(?:per\s*)?(?:pcs|pc|piece))?", re.I)
RANGE_RE = re.compile(rf"(?<![\d.]){_NUM}\s*(?:kg|gm|g|ml)?\s*[-–~]\s*{_NUM}\s*(?:kg|gm|g|ml)(?![a-z])", re.I)
PROMO_RE = re.compile(r"\(?\s*\bbuy\s*\d+\s*(?:pcs\s*)?get\b[^()]*\)?|\(\s*[^()]*\bfree\s*\)", re.I)
PACK_COUNT_RE = re.compile(
    r"\(?\s*\bpack\s*of\s*(\d+)\s*\)?|\(?\s*(?<![\d.])(\d+)\s*(?:(?:pcs|pc|pieces?)\s*)?pack\b\s*\)?", re.I)
PIECES_RE = re.compile(r"(?<![\d.])(\d+)\s*(?:pcs|pc|pieces?)(?![a-z])", re.I)
UNSIZED_RE = re.compile(r"\bbundles?\b|\bper\s*bunch\b", re.I)
EACH_RE = re.compile(r"\beach\b|\bper\s*(?:pcs|pc|piece)\b", re.I)
PER_WORDS_RE = re.compile(r"\(?\s*\bper\s*(?:kg|pcs|pc|piece|bunch)\b\.?\s*\)?|\b(?:each|kg|pcs)\b\.?", re.I)
SUFFIX_RE = re.compile(r"\s*\(Shwapno(?: [^()]*)?\)")


@dataclass(frozen=True)
class Size:
    dim: str            # 'mass' | 'volume' | 'count'
    qty: float          # g / ml / pcs, per unit inside a multipack
    pack: int = 1
    label: str = ""
    approx: bool = False


def _num(value):
    return f"{value:.3f}".rstrip("0").rstrip(".")


def format_quantity(dim, qty):
    """Chaldal-style quantity string: '200 gm', '1 kg', '1.5 ltr', '500 ml', '12 pcs', 'each'."""
    if dim == "mass":
        return f"{_num(qty / 1000)} kg" if qty >= 1000 else f"{_num(qty)} gm"
    if dim == "volume":
        return f"{_num(qty / 1000)} ltr" if qty >= 1000 else f"{_num(qty)} ml"
    return "each" if qty == 1 else f"{_num(qty)} pcs"


def make_size(dim, qty, pack=1, approx=False):
    label = format_quantity(dim, qty)
    if pack > 1:
        label = f"{pack}×{label}"
    return Size(dim, round(float(qty), 3), pack, label, approx)


def _unit(word):
    return UNITS[word.lower().rstrip(".")]


def clean(text):
    return re.sub(r"\s+", " ", str(text or "").replace("\xa0", " ")).strip()


def parse_size(text):
    """Returns the pack size described by `text`, or None if it cannot be read reliably."""
    s = PROMO_RE.sub(" ", clean(text))
    if UNSIZED_RE.search(s):
        return None
    if APPROX_RE.search(s) or RANGE_RE.search(s):
        return make_size("count", 1, approx=True)
    s = TOLERANCE_RE.sub(" ", s)

    multi = MULTI_RE.search(s)
    if multi:
        dim, factor = _unit(multi.group(3))
        return make_size(dim, float(multi.group(2)) * factor, int(multi.group(1)))
    multi = MULTI_REVERSED_RE.search(s)
    if multi:
        dim, factor = _unit(multi.group(2))
        return make_size(dim, float(multi.group(1)) * factor, int(multi.group(3)))

    found = [(float(m.group(1)), *_unit(m.group(2))) for m in SIZE_RE.finditer(s)]
    # Mass or volume wins over a piece count: "8 pcs 496 gm" is 496 g.
    measured = [f for f in found if f[1] != "count"]
    pick = (measured or found)[-1:]
    if pick:
        number, dim, factor = pick[0]
        return make_size(dim, number * factor) if number > 0 else None
    if re.search(r"\bdozen\b", s, re.I):
        return make_size("count", 12)
    if EACH_RE.search(s):
        return make_size("count", 1)
    return None


def load_overrides(path=OVERRIDES_PATH):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    for key, empty in (("synonyms", {}), ("noise", []), ("packaging", []), ("merge_variants", []),
                       ("merge_products", []), ("split", []), ("never_merge", [])):
        data.setdefault(key, empty)
    return data


def _strip_measurements(text):
    for pattern in (TOLERANCE_RE, RANGE_RE, APPROX_RE, MULTI_RE, MULTI_REVERSED_RE, PACK_COUNT_RE, SIZE_RE, PER_WORDS_RE):
        text = pattern.sub(" ", text)
    return text


def product_key(name, overrides=None):
    """Returns (tokens, qualifiers, promo).

    `tokens` identifies the product regardless of size; `qualifiers` (packaging, piece
    count) separates variants of the same size that must not share a price line.
    """
    overrides = overrides or load_overrides()
    text = SUFFIX_RE.sub(" ", clean(name)).lower()
    text = text.replace("'", "").replace("’", "").replace("mr.", "mr ")
    promo = bool(PROMO_RE.search(text))
    text = PROMO_RE.sub(" ", text)

    qualifiers = set()
    size = parse_size(text)
    if size and size.dim != "count":
        counts = [int(a or b) for a, b in PACK_COUNT_RE.findall(text)] + [int(n) for n in PIECES_RE.findall(text)]
        qualifiers.update(f"{n} pcs" for n in counts if n > 1)

    text = _strip_measurements(text)
    tokens = set()
    for token in re.findall(r"\d+(?:\.\d+)?%?|[a-z0-9]+|[\u0980-\u09ff]+", text):
        token = overrides["synonyms"].get(token, token)
        if token in overrides["noise"]:
            continue
        if token in overrides["packaging"]:
            qualifiers.add(token)
        else:
            tokens.add(token)
    return frozenset(tokens), frozenset(qualifiers), promo


def first_token(name, overrides):
    tokens = re.findall(r"[a-z0-9]+", SUFFIX_RE.sub(" ", clean(name)).lower().replace("'", ""))
    return overrides["synonyms"].get(tokens[0], tokens[0]) if tokens else ""


def display_name(name, overrides):
    """The series name without size, tolerance or packaging, keeping the original casing."""
    text = SUFFIX_RE.sub(" ", clean(name))
    text = _strip_measurements(PROMO_RE.sub(" ", text))
    packaging = "|".join(map(re.escape, overrides["packaging"]))
    if packaging:
        text = re.sub(rf"\(\s*(?:{packaging})\s*\)", " ", text, flags=re.I)
    text = re.sub(r"\(\s*\)", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" -–,.+±")
    return text or clean(name)
