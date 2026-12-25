"""Agent loop: Gemini picks a tool, we run it, append the result, and call Gemini again with the full history."""

import json
import os
import sys
import time
from datetime import date
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types
import fastjsonschema

from tools import RUNTIME, TOOL_SCHEMAS, TOOLS, remember_numbers

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env")
load_dotenv(HERE.parent / ".env")

MODEL = os.environ.get("AGENT_MODEL", "gemini-3.5-flash-lite")
MAX_STEPS = 10

SYSTEM_PROMPT = """You are a travel budget agent. Plan a short trip and send it to the user's Telegram.

Rules:
- Every price must come from a tool. Never invent or estimate a number yourself.
- Never do arithmetic yourself: use convert_currency for currencies and calculate_trip_budget for totals.
- Order: get_flight_fare -> get_hotel_rates (checkin = flight departure_date) -> get_meal_prices
  -> convert_currency for anything not already in the trip currency -> calculate_trip_budget -> send_telegram.
- Convert the price of one inexpensive meal and one mid-range meal to the trip currency, then pass
  them as cheap_meal_cost and mid_meal_cost (the calculator works out daily food).
- If a tool returns an error, read it, fix your arguments and retry once; if it still fails, pass 0
  for that cost and clearly mark it as unavailable. Never substitute a guess.
- One failed tool must not stop the plan: still call every other tool. If there is no flight date,
  use a checkin 30 days after today for hotels.
- Before each tool call, write one short sentence saying what you are doing and why.
- send_telegram takes a structured plan: copy total, per_day, breakdown and unavailable exactly from
  calculate_trip_budget, add up to 3 hotel_examples from get_hotel_rates, and one entry per day
  (numbered from 1) with a short title and 1-2 sentences of plan. If it returns an error, fix the
  plan and call it again.
- After send_telegram succeeds, reply with one short sentence confirming it was sent."""


def build_request(p: dict) -> str:
    return (
        f"Plan a {p['days']}-day {p['style']} trip for {p.get('travelers', 1)} traveller(s) "
        f"from {p.get('origin_city') or p['origin']} (IATA {p['origin']}, country code {p.get('origin_country_code') or 'IN'}) "
        f"to {p['city']}, {p['country']} (IATA {p['destination']}, country code {p['country_code']}). "
        f"Show every cost in {p['currency']}. Today is {date.today().isoformat()}. "
        "Then send the plan to my Telegram."
    )


def _coerce_args(name, args):
    """Gemini sometimes sends 4.0 for integers; match the declared schema types."""
    props = next(s for s in TOOL_SCHEMAS if s["name"] == name)["parameters"]["properties"]
    fixed = {}
    for key, value in args.items():
        if props.get(key, {}).get("type") == "integer" and isinstance(value, float) and value.is_integer():
            value = int(value)
        fixed[key] = value
    return fixed


def _strict(schema):
    """Same schema Gemini sees, but unknown fields are rejected."""
    if not isinstance(schema, dict):
        return schema
    out = {k: (_strict(v) if k == "items" else v) for k, v in schema.items()}
    if "properties" in schema:
        out["properties"] = {k: _strict(v) for k, v in schema["properties"].items()}
        out["additionalProperties"] = False
    return out


VALIDATORS = {s["name"]: fastjsonschema.compile(_strict(s["parameters"])) for s in TOOL_SCHEMAS}


def schema_errors(name, args):
    try:
        VALIDATORS[name](args)
        return []
    except fastjsonschema.JsonSchemaValueException as exc:
        return [exc.message.replace("data.", "", 1).replace("data ", "arguments ", 1)]


def run_tool(name, args):
    func = TOOLS.get(name)
    if not func:
        return {"error": f"Unknown tool '{name}'. Available: {', '.join(TOOLS)}."}
    args = _coerce_args(name, args)
    problems = schema_errors(name, args)
    if problems:
        return {"error": f"Arguments for {name} do not match its schema: " + "; ".join(problems) + ". Fix them and call again."}
    try:
        result = func(**args)
        if "error" not in result:
            remember_numbers(result)
        return result
    except TypeError as exc:
        return {"error": f"Bad arguments for {name}: {exc}. Check the tool schema."}
    except Exception as exc:  # a tool bug must not kill the loop
        return {"error": f"{name} failed: {exc.__class__.__name__}: {exc}"}


def run_agent(params: dict):
    """Yields steps: {"type": "user"|"thought"|"text"|"tool_call"|"tool_result"|"final"|"error", ...}."""
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        yield {"type": "error", "text": "GEMINI_API_KEY is missing from .env."}
        return

    RUNTIME.update(seen=set(), budget=None, plan_text=None)
    sent = False
    client = genai.Client(api_key=key)
    config = types.GenerateContentConfig(
        system_instruction=SYSTEM_PROMPT,
        tools=[types.Tool(function_declarations=[
            types.FunctionDeclaration(name=s["name"], description=s["description"], parameters_json_schema=s["parameters"])
            for s in TOOL_SCHEMAS
        ])],
        automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
        thinking_config=types.ThinkingConfig(include_thoughts=True),
        temperature=0.3,
    )

    query = build_request(params)
    history = [types.Content(role="user", parts=[types.Part(text=query)])]
    yield {"type": "user", "text": query}

    for step in range(1, MAX_STEPS + 1):
        started = time.time()
        try:
            response = client.models.generate_content(model=MODEL, contents=history, config=config)
        except Exception as exc:
            yield {"type": "error", "text": f"Gemini call {step} failed: {exc}"}
            return

        content = response.candidates[0].content if response.candidates else None
        if not content or not content.parts:
            yield {"type": "error", "text": f"Gemini returned an empty reply on call {step}."}
            return
        history.append(content)  # keeps thought signatures, which Gemini 3 needs on the next call

        calls, texts = [], []
        for part in content.parts:
            if part.thought and part.text:
                yield {"type": "thought", "step": step, "text": part.text.strip()}
            elif part.function_call:
                calls.append(part.function_call)
            elif part.text and part.text.strip():
                texts.append(part.text.strip())

        ms = int((time.time() - started) * 1000)
        if not calls:
            closing = "\n\n".join(texts)
            text = f"{RUNTIME['plan_text']}\n\n{closing}".strip() if sent else closing
            yield {"type": "final", "step": step, "text": text, "ms": ms}
            return
        if texts:
            yield {"type": "text", "step": step, "text": "\n\n".join(texts), "ms": ms}

        results = []
        for call in calls:
            args = dict(call.args or {})
            yield {"type": "tool_call", "step": step, "name": call.name, "args": args}
            result = run_tool(call.name, args)
            sent = sent or (call.name == "send_telegram" and "error" not in result)
            yield {"type": "tool_result", "step": step, "name": call.name, "result": result, "ok": "error" not in result}
            results.append(types.Part.from_function_response(name=call.name, response=result))
        history.append(types.Content(role="user", parts=results))

    yield {"type": "error", "text": f"Stopped after {MAX_STEPS} Gemini calls without a final answer."}


def _print_step(s):
    kind = s["type"]
    if kind == "tool_call":
        print(f"\n🔧 {s['name']}({json.dumps(s['args'], ensure_ascii=False)})")
    elif kind == "tool_result":
        print(f"{'✅' if s['ok'] else '❌'} {json.dumps(s['result'], ensure_ascii=False)[:600]}")
    else:
        label = {"user": "🧑 Query", "thought": "💭 Thinking", "text": "🤖 Gemini", "final": "🏁 Final", "error": "⚠️ Error"}[kind]
        print(f"\n{label}: {s['text']}")


if __name__ == "__main__":
    # python agent.py DEL BKK Bangkok Thailand TH 4 mid
    a = sys.argv[1:] or ["DEL", "BKK", "Bangkok", "Thailand", "TH", "4", "mid"]
    sys.stdout.reconfigure(encoding="utf-8")
    request = {
        "origin": a[0], "destination": a[1], "city": a[2], "country": a[3], "country_code": a[4],
        "days": int(a[5]), "style": a[6], "currency": a[7] if len(a) > 7 else "INR", "travelers": 1,
    }
    for item in run_agent(request):
        _print_step(item)
