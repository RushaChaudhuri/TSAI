"""The agent's tools. Each returns a dict; failures return {"error": "..."} telling the model how to fix the call."""

import os
import re
import statistics
from datetime import date, timedelta

import requests

TIMEOUT = 15
SESSION = requests.Session()

# travelpayouts_token is set per request by the server; seen holds every number tools have returned this run.
RUNTIME = {"travelpayouts_token": "", "seen": set()}


def _env(name):
    return os.environ.get(name, "").strip()


def remember_numbers(value):
    if isinstance(value, bool):
        return
    if isinstance(value, (int, float)):
        RUNTIME["seen"].add(float(value))
    elif isinstance(value, dict):
        for v in value.values():
            remember_numbers(v)
    elif isinstance(value, list):
        for v in value:
            remember_numbers(v)


def _untraced(field, value):
    """Money inputs must come from an earlier tool result (0 = unavailable)."""
    if value == 0 or any(abs(value - s) <= max(0.01, abs(s) * 0.01) for s in RUNTIME["seen"]):
        return None
    return (f"{field}={value} does not match any number returned by a tool. Do not invent prices: "
            f"use the exact value from a tool result (convert it first if needed), or pass 0 if that cost is unavailable.")


def _parse_day(value, field):
    try:
        return date.fromisoformat(str(value)), None
    except ValueError:
        return None, f"{field} must be YYYY-MM-DD, got '{value}'."


def _get_json(method, url, **kwargs):
    """Returns (json, error_message)."""
    try:
        response = SESSION.request(method, url, timeout=TIMEOUT, **kwargs)
    except requests.RequestException as exc:
        return None, f"Could not reach {url.split('/')[2]}: {exc.__class__.__name__}. Retry once, then continue without this data."
    try:
        body = response.json()
    except ValueError:
        body = None
    if response.status_code in (401, 403):
        return None, f"{url.split('/')[2]} rejected the API key (HTTP {response.status_code}). Tell the user to check the key in .env."
    if response.status_code == 429:
        return None, f"{url.split('/')[2]} rate limit reached. Do not retry; continue without this data and say so."
    if not response.ok:
        detail = body.get("error") if isinstance(body, dict) else None
        if isinstance(detail, dict):
            detail = detail.get("message") or detail.get("description")
        return None, f"{url.split('/')[2]} returned HTTP {response.status_code}: {detail or response.text[:200]}"
    return body, None


# ---------- 1. flights ----------

def get_flight_fare(origin_iata: str, destination_iata: str, currency: str) -> dict:
    token = RUNTIME["travelpayouts_token"] or _env("TRAVELPAYOUTS_TOKEN")
    if not token:
        return {"error": "No Travelpayouts token. Tell the user to add TRAVELPAYOUTS_TOKEN to .env or save it in the extension Settings."}
    for field, code in (("origin_iata", origin_iata), ("destination_iata", destination_iata)):
        if not re.fullmatch(r"[A-Za-z]{3}", str(code or "")):
            return {"error": f"{field} must be a 3-letter IATA code like 'DEL' or 'BKK', got '{code}'."}
    if not re.fullmatch(r"[A-Za-z]{3}", str(currency or "")):
        return {"error": f"currency must be a 3-letter ISO code like 'INR', got '{currency}'."}

    body, error = _get_json(
        "GET",
        "https://api.travelpayouts.com/aviasales/v3/prices_for_dates",
        params={
            "origin": origin_iata.upper(),
            "destination": destination_iata.upper(),
            "one_way": "false",
            "sorting": "price",
            "currency": currency.lower(),
            "limit": 30,
        },
        headers={"X-Access-Token": token},
    )
    if error:
        return {"error": error}

    today = date.today().isoformat()
    tickets = [t for t in (body or {}).get("data") or [] if str(t.get("departure_at", ""))[:10] > today]
    if not tickets:
        return {"error": f"No recent fares found from {origin_iata.upper()} to {destination_iata.upper()}. Try a nearby major airport code, or continue and say the flight price is unknown."}

    best = min(tickets, key=lambda t: t.get("price", float("inf")))
    return {
        "price": best["price"],
        "currency": currency.upper(),
        "trip": "return" if best.get("return_at") else "one-way",
        "departure_date": best["departure_at"][:10],
        "return_date": (best.get("return_at") or "")[:10] or None,
        "airline": best.get("airline"),
        "stops": best.get("transfers"),
        "note": "Cheapest fare other travellers found recently on Aviasales; live price can differ.",
    }


# ---------- 2. hotels ----------

STAR_FILTER = {"budget": [2.0, 2.5, 3.0], "mid": [3.5, 4.0, 4.5]}


def _offer_total(room_types):
    totals = []
    for room in room_types or []:
        amount = (room.get("offerRetailRate") or {}).get("amount")
        if amount is None:
            for rate in room.get("rates") or []:
                total = ((rate.get("retailRate") or {}).get("total") or [{}])[0]
                amount = total.get("amount")
                if amount is not None:
                    break
        if amount is not None:
            totals.append(float(amount))
    return min(totals) if totals else None


def get_hotel_rates(city: str, country_code: str, checkin: str, nights: int, style: str, guest_nationality: str = "IN") -> dict:
    key = _env("LITEAPI_KEY")
    if not key:
        return {"error": "LITEAPI_KEY is missing from .env. Continue without hotel prices and tell the user."}
    if not re.fullmatch(r"[A-Za-z]{2}", str(country_code or "")):
        return {"error": f"country_code must be a 2-letter ISO code like 'TH', got '{country_code}'."}
    start, error = _parse_day(checkin, "checkin")
    if error:
        return {"error": error}
    if start <= date.today():
        return {"error": f"checkin must be a future date, got '{checkin}'. Use the flight's departure_date."}
    if not isinstance(nights, int) or not 1 <= nights <= 14:
        return {"error": f"nights must be a whole number from 1 to 14, got '{nights}'."}
    if style not in STAR_FILTER:
        return {"error": f"style must be 'budget' or 'mid', got '{style}'."}

    body, error = _get_json(
        "POST",
        "https://api.liteapi.travel/v3.0/hotels/rates",
        headers={"X-API-Key": key, "accept": "application/json"},
        json={
            "cityName": city,
            "countryCode": country_code.upper(),
            "starRating": STAR_FILTER[style],
            "checkin": start.isoformat(),
            "checkout": (start + timedelta(days=nights)).isoformat(),
            "occupancies": [{"adults": 1}],
            "currency": "USD",
            "guestNationality": (guest_nationality or "IN").upper(),
            "maxRatesPerHotel": 1,
            "limit": 20,
            "timeout": 10,
        },
    )
    if error:
        return {"error": error}

    names = {h.get("id"): h.get("name") for h in (body or {}).get("hotels") or []}
    offers = []
    for hotel in (body or {}).get("data") or []:
        total = _offer_total(hotel.get("roomTypes"))
        if total:
            offers.append((total / nights, names.get(hotel.get("hotelId")) or hotel.get("hotelId")))
    if not offers:
        return {"error": f"No {style} hotel rates found in {city}, {country_code.upper()} for {checkin}. Try style 'mid' or 'budget', or a different checkin date."}

    offers.sort()
    cheapest = offers[:5]
    return {
        "nightly_price_usd": round(statistics.median(p for p, _ in cheapest), 2),
        "currency": "USD",
        "hotels_compared": len(offers),
        "examples": [{"name": n, "nightly_usd": round(p, 2)} for p, n in cheapest[:3]],
        "note": "Median nightly rate of the 5 cheapest matching hotels, 1 adult, LiteAPI.",
    }


# ---------- 3. meals ----------

def get_meal_prices(country: str) -> dict:
    key = _env("WORLDPRICEATLAS_KEY")
    if not key:
        return {"error": "WORLDPRICEATLAS_KEY is missing from .env. Continue without meal prices and tell the user."}
    slug = re.sub(r"[^a-z0-9]+", "-", str(country or "").strip().lower()).strip("-")
    if not slug:
        return {"error": "country is required, e.g. 'Thailand'."}

    body, error = _get_json(
        "GET",
        "https://worldpriceatlas.com/api/public/v1/prices",
        params={"country": slug},
        headers={"Authorization": f"Bearer {key}"},
    )
    if error:
        if "HTTP 404" in error:
            return {"error": f"Unknown country '{country}'. Use the full English country name, e.g. 'Thailand' or 'United Kingdom'."}
        return {"error": error}

    prices = {item.get("categoryKey"): item.get("median") for item in (body or {}).get("data") or []}
    cheap, mid = prices.get("budget-meal"), prices.get("midrange-meal")
    if cheap is None and mid is None:
        return {"error": f"No restaurant meal prices for '{country}'. Pass 0 for meal costs and say food is unavailable."}
    return {
        "country": country,
        "currency": "USD",
        "cheap_meal_usd": round(cheap if cheap is not None else mid, 2),
        "mid_meal_usd": round(mid if mid is not None else cheap, 2),
        "mcmeal_usd": round(prices["mcmeal"], 2) if prices.get("mcmeal") is not None else None,
        "note": "Median observed restaurant prices per person, World Price Atlas.",
    }


# ---------- 4. currency ----------

def convert_currency(amount: float, from_code: str, to_code: str) -> dict:
    try:
        amount = float(amount)
    except (TypeError, ValueError):
        return {"error": f"amount must be a number, got '{amount}'."}
    untraced = _untraced("amount", amount)
    if untraced:
        return {"error": untraced}
    codes = []
    for field, code in (("from_code", from_code), ("to_code", to_code)):
        if not re.fullmatch(r"[A-Za-z]{3}", str(code or "")):
            return {"error": f"{field} must be a 3-letter ISO code like 'THB', got '{code}'."}
        codes.append(code.upper())
    src, dst = codes

    body, error = _get_json("GET", f"https://open.er-api.com/v6/latest/{src}")
    if error or (body or {}).get("result") != "success":
        return {"error": error or f"Unknown currency '{src}'. Use ISO codes like 'THB', 'INR', 'USD'."}
    rate = body["rates"].get(dst)
    if rate is None:
        return {"error": f"Unknown currency '{dst}'. Use ISO codes like 'THB', 'INR', 'USD'."}
    return {"amount": amount, "from": src, "to": dst, "rate": rate, "converted": round(amount * rate, 2)}


# ---------- 5. budget ----------

def calculate_trip_budget(flight_cost: float, nightly_hotel_cost: float, cheap_meal_cost: float,
                          mid_meal_cost: float, days: int, travelers: int = 1) -> dict:
    values = {"flight_cost": flight_cost, "nightly_hotel_cost": nightly_hotel_cost,
              "cheap_meal_cost": cheap_meal_cost, "mid_meal_cost": mid_meal_cost}
    for field, value in values.items():
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            return {"error": f"{field} must be a number >= 0 in the trip currency, got '{value}'. Convert it first with convert_currency."}
        untraced = _untraced(field, value)
        if untraced:
            return {"error": untraced}
    if not isinstance(days, int) or not 3 <= days <= 5:
        return {"error": f"days must be 3, 4 or 5, got '{days}'."}
    if not isinstance(travelers, int) or not 1 <= travelers <= 6:
        return {"error": f"travelers must be 1 to 6, got '{travelers}'."}

    nights = days - 1
    rooms = (travelers + 1) // 2
    daily_food = 2 * cheap_meal_cost + mid_meal_cost
    lines = {
        "flights": flight_cost * travelers,
        "hotel": nightly_hotel_cost * nights * rooms,
        "food": daily_food * days * travelers,
    }
    total = sum(lines.values())
    RUNTIME["budget"] = result = {
        "days": days,
        "nights": nights,
        "travelers": travelers,
        "rooms": rooms,
        "daily_food_per_person": round(daily_food, 2),
        "breakdown": {k: round(v, 2) for k, v in lines.items()},
        "unavailable": [k for k, v in values.items() if v == 0],
        "total": round(total, 2),
        "per_person": round(total / travelers, 2),
        "per_day": round(total / days, 2),
    }
    return result


# ---------- 6. telegram ----------

UNAVAILABLE_KEYS = ["flight_cost", "nightly_hotel_cost", "cheap_meal_cost", "mid_meal_cost"]

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string", "minLength": 5, "maxLength": 80, "description": "e.g. '4-day mid-range trip: Delhi to Bangkok'"},
        "currency": {"type": "string", "pattern": "^[A-Z]{3}$", "description": "Trip currency, e.g. 'INR'"},
        "total": {"type": "number", "description": "total from calculate_trip_budget"},
        "per_day": {"type": "number", "description": "per_day from calculate_trip_budget"},
        "breakdown": {
            "type": "object",
            "properties": {
                "flights": {"type": "number"},
                "hotel": {"type": "number"},
                "food": {"type": "number"},
            },
            "required": ["flights", "hotel", "food"],
            "description": "breakdown from calculate_trip_budget, copied exactly",
        },
        "unavailable": {
            "type": "array",
            "items": {"type": "string", "enum": UNAVAILABLE_KEYS},
            "description": "unavailable list from calculate_trip_budget",
        },
        "hotel_examples": {"type": "array", "items": {"type": "string", "maxLength": 80}, "maxItems": 3},
        "days": {
            "type": "array",
            "minItems": 3,
            "maxItems": 5,
            "items": {
                "type": "object",
                "properties": {
                    "day": {"type": "integer", "minimum": 1, "maximum": 5},
                    "title": {"type": "string", "minLength": 3, "maxLength": 60},
                    "plan": {"type": "string", "minLength": 10, "maxLength": 300},
                },
                "required": ["day", "title", "plan"],
            },
        },
    },
    "required": ["title", "currency", "total", "per_day", "breakdown", "unavailable", "days"],
}


def _check_plan_numbers(plan):
    """The plan must repeat calculate_trip_budget's numbers, not retype them."""
    budget = RUNTIME.get("budget")
    if not budget:
        return "Call calculate_trip_budget before send_telegram."
    pairs = [("total", plan["total"], budget["total"]), ("per_day", plan["per_day"], budget["per_day"])]
    pairs += [(f"breakdown.{k}", plan["breakdown"][k], v) for k, v in budget["breakdown"].items()]
    for field, got, want in pairs:
        if abs(got - want) > 1:
            return f"{field}={got} does not match calculate_trip_budget ({want}). Copy the numbers exactly."
    if sorted(plan["unavailable"]) != sorted(budget["unavailable"]):
        return f"unavailable={plan['unavailable']} does not match calculate_trip_budget ({budget['unavailable']})."
    if len(plan["days"]) != budget["days"]:
        return f"days has {len(plan['days'])} entries but the trip is {budget['days']} days."
    if [d["day"] for d in plan["days"]] != list(range(1, budget["days"] + 1)):
        return f"days must be numbered 1 to {budget['days']} in order."
    return None


def format_plan(plan):
    cur = plan["currency"]
    money = lambda v: f"{cur} {v:,.0f}"
    missing = set(plan["unavailable"])
    status = {
        "flights": "flight_cost" in missing,
        "hotel": "nightly_hotel_cost" in missing,
        "food": "cheap_meal_cost" in missing or "mid_meal_cost" in missing,
    }
    lines = [plan["title"], "", f"Total: {money(plan['total'])} ({money(plan['per_day'])} per day)", "", "Breakdown:"]
    for key, label in (("flights", "Flights"), ("hotel", "Hotel"), ("food", "Food")):
        lines.append(f"- {label}: {'unavailable' if status[key] else money(plan['breakdown'][key])}")
    if plan.get("hotel_examples"):
        lines.append(f"- Hotels to look at: {', '.join(plan['hotel_examples'])}")
    lines.append("")
    for d in plan["days"]:
        lines.append(f"Day {d['day']}: {d['title']}")
        lines.append(f"  {d['plan']}")
    lines += ["", "Prices are estimates from Aviasales, LiteAPI and World Price Atlas."]
    return "\n".join(lines)


def send_telegram(plan: dict) -> dict:
    problem = _check_plan_numbers(plan)
    if problem:
        return {"error": problem}
    text = format_plan(plan)
    RUNTIME["plan_text"] = text
    if len(text) > 4096:
        return {"error": f"Plan is {len(text)} characters; Telegram allows 4096. Shorten the day plans and retry."}

    token, chat_id = _env("TELEGRAM_BOT_TOKEN"), _env("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        return {"sent": False, "warning": "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing from .env; plan was validated but not sent. Tell the user."}
    body, error = _get_json("POST", f"https://api.telegram.org/bot{token}/sendMessage",
                            json={"chat_id": chat_id, "text": text})
    if error:
        return {"error": error.replace(token, "***")}
    if not body.get("ok"):
        return {"error": f"Telegram refused the message: {body.get('description')}. If it says 'chat not found', message the bot once first."}
    return {"sent": True, "characters": len(text)}


# ---------- schemas ----------

TOOLS = {
    "get_flight_fare": get_flight_fare,
    "get_hotel_rates": get_hotel_rates,
    "get_meal_prices": get_meal_prices,
    "convert_currency": convert_currency,
    "calculate_trip_budget": calculate_trip_budget,
    "send_telegram": send_telegram,
}

TOOL_SCHEMAS = [
    {
        "name": "get_flight_fare",
        "description": "Cheapest recent return (or one-way) fare between two airports/cities from Aviasales data. Returns price, departure_date and return_date.",
        "parameters": {
            "type": "object",
            "properties": {
                "origin_iata": {"type": "string", "description": "3-letter IATA city or airport code, e.g. 'DEL'"},
                "destination_iata": {"type": "string", "description": "3-letter IATA city or airport code, e.g. 'BKK'"},
                "currency": {"type": "string", "description": "ISO currency for the price, e.g. 'INR'"},
            },
            "required": ["origin_iata", "destination_iata", "currency"],
        },
    },
    {
        "name": "get_hotel_rates",
        "description": "Typical nightly hotel price in USD for a city and dates (median of the 5 cheapest matching hotels) plus example hotel names.",
        "parameters": {
            "type": "object",
            "properties": {
                "city": {"type": "string", "description": "City name in English, e.g. 'Bangkok'"},
                "country_code": {"type": "string", "description": "2-letter ISO country code, e.g. 'TH'"},
                "checkin": {"type": "string", "description": "Check-in date YYYY-MM-DD; use the flight departure_date"},
                "nights": {"type": "integer", "description": "Number of nights, usually days - 1"},
                "style": {"type": "string", "enum": ["budget", "mid"], "description": "budget = 2-3 star, mid = 3.5-4.5 star"},
                "guest_nationality": {"type": "string", "description": "2-letter ISO code of the traveller's country, e.g. 'IN'"},
            },
            "required": ["city", "country_code", "checkin", "nights", "style"],
        },
    },
    {
        "name": "get_meal_prices",
        "description": "Median price in USD of one inexpensive restaurant meal and one mid-range restaurant meal per person in a country.",
        "parameters": {
            "type": "object",
            "properties": {"country": {"type": "string", "description": "Full English country name, e.g. 'Thailand'"}},
            "required": ["country"],
        },
    },
    {
        "name": "convert_currency",
        "description": "Convert an amount between currencies using today's exchange rate. amount must be an exact number from an earlier tool result.",
        "parameters": {
            "type": "object",
            "properties": {
                "amount": {"type": "number", "description": "Amount to convert"},
                "from_code": {"type": "string", "description": "ISO code, e.g. 'USD'"},
                "to_code": {"type": "string", "description": "ISO code, e.g. 'INR'"},
            },
            "required": ["amount", "from_code", "to_code"],
        },
    },
    {
        "name": "calculate_trip_budget",
        "description": ("Exact trip total and breakdown (food = 2 cheap meals + 1 mid-range meal per person per day). "
                        "Every money input must be an exact number from an earlier tool result, already in the trip currency; "
                        "pass 0 for a cost that is unavailable. Hotel is per room per night; 2 travellers share a room."),
        "parameters": {
            "type": "object",
            "properties": {
                "flight_cost": {"type": "number", "description": "Flight price per person"},
                "nightly_hotel_cost": {"type": "number", "description": "Hotel price per room per night"},
                "cheap_meal_cost": {"type": "number", "description": "Price of one inexpensive meal"},
                "mid_meal_cost": {"type": "number", "description": "Price of one mid-range meal per person (use cheap_meal_cost if unknown)"},
                "days": {"type": "integer", "description": "Trip length in days: 3, 4 or 5"},
                "travelers": {"type": "integer", "description": "Number of travellers, default 1"},
            },
            "required": ["flight_cost", "nightly_hotel_cost", "cheap_meal_cost", "mid_meal_cost", "days"],
        },
    },
    {
        "name": "send_telegram",
        "description": ("Validate the finished trip plan and send it to the user's Telegram. The plan's money fields must "
                        "be copied exactly from calculate_trip_budget; the message text is formatted for you."),
        "parameters": {
            "type": "object",
            "properties": {"plan": PLAN_SCHEMA},
            "required": ["plan"],
        },
    },
]
