# Continent Fares

Chrome extension that shows the **cheapest one-way flights** from your city to each continent over the next 6 months, plus a short **AI travel idea** when you hover a destination.

Built for TSAI Session 1: Gemini (free tier), streaming, JSON schema validation with retry, and a two-model baseline eval.

## Features

- Cheapest fares per continent (Travelpayouts / Aviasales cache API)
- Hover a city → itinerary **streams** in, then a validated card replaces the raw text
- Click a fare → opens the booking search on Aviasales
- JSON schema + validation; **one retry** with the error message on failure
- In-extension eval log: compare **Gemini 3.5 Flash-Lite** (hover) vs **Gemini 3.1 Flash-Lite** (compare)

## Setup

1. Clone or download this folder.
2. Copy `.env.example` to `.env` and add:
   - `GEMINI_API_KEY` from [Google AI Studio](https://aistudio.google.com/)
   - Optional: `TRAVELPAYOUTS_TOKEN` (or paste it in Settings)
3. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → select `continent-fares`.

Never commit `.env`.

## How the AI path works

1. Hover starts a Gemini stream (`gemini-3.5-flash-lite`).
2. Raw JSON appears as tokens arrive.
3. Reply is validated against a fixed schema (`city`, `country`, `tagline`, `day_plan[3]`, `tip`).
4. If invalid → retry once, including the validation error in the prompt.
5. Settings → **Compare with 3.1 Flash-Lite** re-runs the same hovered cities on the second model and fills the table.

## Agent: "Send me estimates" (Session 3)

Hover a city, pick 3–5 days and a style, then click **Send me estimates**. A local Python agent calls Gemini in a loop (full history on every call), runs tools, streams each step back to the popup, and sends the finished plan to Telegram.

| Tool | Source |
| --- | --- |
| `get_flight_fare` | Travelpayouts / Aviasales |
| `get_hotel_rates` | LiteAPI (sandbox) |
| `get_meal_prices` | World Price Atlas |
| `convert_currency` | open.er-api.com (no key) |
| `calculate_trip_budget` | Python arithmetic |
| `send_telegram` | Telegram Bot API |

Validation:

- **Tool arguments:** every call is checked against that tool's JSON schema (`fastjsonschema`, unknown fields rejected) before it runs; errors go back to Gemini so it can fix the call.
- **No invented prices:** `convert_currency` and `calculate_trip_budget` reject any amount that didn't come from an earlier tool result.
- **Final plan:** `send_telegram` takes a structured plan (title, total, breakdown, one entry per day). It must match the plan schema and repeat `calculate_trip_budget`'s numbers exactly; the Telegram message is then formatted in Python from the validated plan.

Run it:

```text
cd continent-fares/agent
python -m pip install -r requirements.txt
uvicorn server:app --port 8000      # keep this running while using the button
python agent.py DEL BKK Bangkok Thailand TH 4 mid   # or test from the terminal
```

Keys go in `continent-fares/.env` (see `.env.example`).

## Baseline results

Task set: 5 destinations recorded by hovering, then compared on the second model.  
Date: 17 Dec 2026 · Cost: **$0 / free tier**

| Model | N | Success | Valid JSON | Avg latency | Tokens (in / out) | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **3.5 Flash-Lite** (hover) | 5 | **100%** | **100%** | 3,017 ms | 286 / 618 | $0 |
| **3.1 Flash-Lite** (compare) | 5 | **100%** | **100%** | 4,272 ms | 286 / 580 | $0 |

### Per-city latency

| City | Country | 3.5 Flash-Lite | 3.1 Flash-Lite |
| --- | --- | ---: | ---: |
| Dhaka | Bangladesh | 1,278 ms | 1,762 ms |
| Bangkok | Thailand | 1,313 ms | 1,294 ms |
| Kuala Lumpur | Malaysia | 1,509 ms | 5,426 ms |
| Melbourne | Australia | 9,512 ms | 11,991 ms |
| Lima | Peru | 1,472 ms | 889 ms |

**Takeaway:** Both models hit 100% valid JSON on this run. 3.5 Flash-Lite is a bit faster on average and is used for the live hover UX; 3.1 Flash-Lite is the second baseline model for comparison.

Raw export: [`eval-results.csv`](eval-results.csv)

## Demo

<!-- Add your YouTube link below after upload -->
**YouTube:** _add link here_

## Project layout

| File | Role |
| --- | --- |
| `popup.js` / `popup.html` / `popup.css` | UI, hover, settings, eval table |
| `itinerary.js` | Gemini stream, schema, validate, retry |
| `eval_log.js` | Hover log, compare pass, CSV export |
| `env.js` | Load keys from `.env` |
| `manifest.json` | MV3 permissions (Travelpayouts + Gemini) |

## License

Course assignment project — use freely for learning.
