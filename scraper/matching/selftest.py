"""Plain-assert checks for the size parser and product keys. Run: python scraper/matching/selftest.py"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from matching.normalize import load_overrides, parse_size, product_key  # noqa: E402
from sources.shwapno import series_base_name  # noqa: E402

OVERRIDES = load_overrides()


def size(text):
    s = parse_size(text)
    return None if s is None else (s.dim, s.qty, s.pack, s.approx)


def key(name):
    return product_key(name, OVERRIDES)


assert size("Mama Noodles 496(±)124gm") == ("mass", 496, 1, False)
assert size("Maggi Noodles 5X70gm") == ("mass", 70, 5, False)
assert size("Pusti Soyabean Oil 1Ltr.") == ("volume", 1000, 1, False)
assert size("Shan Masala 37.5gm") == ("mass", 37.5, 1, False)
assert size("± 25 gm 500 gm") == ("mass", 500, 1, False)
assert size("Narikel (Coconut) 600gm+ Per Pcs") == ("count", 1, 1, True)
assert size("Pudinapata Per Bunch") is None
assert size("1 bundle") is None
assert size("Mr. Noodles 8 pcs 496 gm") == ("mass", 496, 1, False)
assert size("each") == ("count", 1, 1, False)
assert size("12 pcs") == ("count", 12, 1, False)
assert size("1 dozen") == ("count", 12, 1, False)
assert size("Beijing Hash (Duck) Dressed (2-3 kg)")[3] is True
assert size("7up Lemon") is None
assert parse_size("5X70gm").label == "5×70 gm"

assert key("Teer Soyabean Oil 5Ltr.") == key("Teer Fortified Soyabean Oil 5 ltr")
assert key("Radhuni Cumin (Jeera) Powder 100gm") == key("Radhuni Cumin (Jira) Powder 100 gm")
assert key("Shosha (Cucumber) 1 kg")[0] == key("Shosha (Cucumber) ± 25 gm 500 gm")[0]
assert key("ACI Pure Coriander Powder 200gm (Jar)") != key("ACI Pure Coriander Powder 200gm (Pouch)")
assert key("ACI Pure Coriander Powder 200gm (Jar)")[0] == key("ACI Pure Coriander Powder 200 gm")[0]
assert key("Dekko Egg Noodles 150(±)20gm (Buy3 Get1 Free)")[2] is True
assert key("Dekko Egg Noodles 150 gm")[2] is False
assert key("Arla Milk 1.5% 1Ltr.")[0] != key("Arla Milk 3.5% 1Ltr.")[0]
assert key("Chopstick Yummy Masala Noodles 248gm")[0] != key("Chopstick Deshi Masala Noodles 248gm")[0]
assert key("Lux Soap 100gm (3 Pcs)")[1] != key("Lux Soap 100gm")[1]
assert key("Teer Sugar 1kg (Shwapno)") == key("Teer Sugar 1 kg")
assert key("Sugar Free Gold 100gm")[2] is False

assert series_base_name("Sheem Bichi (Bean Seed) Kg") == "Sheem Bichi (Bean Seed)"
assert series_base_name("Peyara (Guava) Per Kg") == "Peyara (Guava)"
assert series_base_name("Alu (Potato) 1kg") == "Alu (Potato)"
assert series_base_name("Duck Dressed (2-3 kg)") == "Duck Dressed (2-3 kg)"
assert series_base_name("Big Fish 5kg") == "Big Fish 5kg"

print("All normalize checks passed.")
