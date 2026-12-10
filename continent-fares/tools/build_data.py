"""Builds the lookup tables bundled with the extension.

Downloads public reference data (no token needed) and writes three small
JSON files into ../data:

  places.json    {"BLR": ["Bengaluru", "IN", 1], ...}   code -> [city name, country, pickable as origin]
  countries.json {"IN": ["India", "AS"], ...}           code -> [country name, continent]
  airlines.json  {"6E": "IndiGo", ...}                  code -> airline name

Run:  python build_data.py
"""

import json
import pathlib
import urllib.request

HERE = pathlib.Path(__file__).parent
RAW = HERE / "raw"
OUT = HERE.parent / "data"

SOURCES = {
    "cities.json": "https://api.travelpayouts.com/data/en/cities.json",
    "airports.json": "https://api.travelpayouts.com/data/en/airports.json",
    "airlines.json": "https://api.travelpayouts.com/data/en/airlines.json",
    "countries.json": "https://api.travelpayouts.com/data/en/countries.json",
    "iso.json": "https://raw.githubusercontent.com/lukes/ISO-3166-Countries-with-Regional-Codes/master/all/all.json",
}

# Country codes used by the flight data that the ISO list does not classify.
EXTRA_CONTINENTS = {
    "XK": "EU",  # Kosovo
    "AN": "NA",  # Netherlands Antilles (retired code)
    "AQ": "AN",  # Antarctica
    "TW": "AS",  # Taiwan
    "NY": "AS",  # Northern Cyprus (Cyprus is classed as Western Asia)
    "AB": "AS",  # Abkhazia (Georgia is classed as Western Asia)
    "KX": "EU",  # Crimea
}


def load(name):
    path = RAW / name
    if not path.exists():
        RAW.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(SOURCES[name], headers={"User-Agent": "Mozilla/5.0"})
        path.write_bytes(urllib.request.urlopen(request, timeout=60).read())
    return json.loads(path.read_text(encoding="utf-8"))


def continent_of(iso_row):
    region = iso_row["region"]
    if region == "Americas":
        return "SA" if iso_row["intermediate-region"] == "South America" else "NA"
    return {"Africa": "AF", "Asia": "AS", "Europe": "EU", "Oceania": "OC"}.get(region)


def write(name, obj):
    OUT.mkdir(parents=True, exist_ok=True)
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    (OUT / name).write_text(text, encoding="utf-8")
    print(f"{name}: {len(obj)} entries, {len(text.encode('utf-8')) // 1024} KB")


def main():
    continents = {row["alpha-2"]: continent_of(row) for row in load("iso.json")}
    continents.update(EXTRA_CONTINENTS)

    countries = {}
    for row in load("countries.json"):
        code = row["code"]
        continent = continents.get(code)
        if continent is None:
            print(f"  no continent for country {code} ({row.get('name')}), skipped")
            continue
        countries[code] = [row.get("name") or row["name_translations"].get("en") or code, continent]

    places = {}
    city_names = {}
    for row in load("cities.json"):
        name = row.get("name") or row["name_translations"].get("en")
        if not name or not row.get("country_code"):
            continue
        city_names[row["code"]] = name
        places[row["code"]] = [name, row["country_code"], 1 if row.get("has_flightable_airport") else 0]

    # Airport codes that differ from their city code (e.g. LHR -> London).
    for row in load("airports.json"):
        code = row["code"]
        if code in places or row.get("iata_type") != "airport" or not row.get("country_code"):
            continue
        name = city_names.get(row.get("city_code")) or row.get("name") or row["name_translations"].get("en")
        if name:
            places[code] = [name, row["country_code"], 0]

    airlines = {}
    for row in load("airlines.json"):
        name = row.get("name") or row["name_translations"].get("en")
        if row.get("code") and name:
            airlines[row["code"]] = name

    write("places.json", places)
    write("countries.json", countries)
    write("airlines.json", airlines)

    missing = sorted({cc for _, cc, _ in places.values() if cc not in countries})
    print("place country codes without a continent:", missing or "none")


if __name__ == "__main__":
    main()
