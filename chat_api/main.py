"""IntelliReserve assistant (FastAPI, 127.0.0.1:8001). Local and free: no paid APIs.

Design
  * Understanding is DETERMINISTIC (chat_api/parsing.py): intent, dates in the
    campus timezone, and room/block names resolved against the rooms that
    actually exist (the Node API sends the active room list with each message).
  * Numbers come only from the forecasting service (HTTP, port 5005); the text
    around them is templated, so nothing is invented.
  * TinyLlama (via Ollama) is used for one narrow job: when the message clearly
    asks about demand but the parser found no date, it may extract a date
    phrase. Its output is untrusted: the date must parse, be within a year, and
    the phrase must literally appear in the message, otherwise it is discarded.
    Even a valid guess is only offered as a question ("Did you mean …?"); a
    forecast is never produced from an LLM-derived date.
  * The assistant cannot see bookings, check availability or make bookings,
    and says so.
"""
from __future__ import annotations

import json
import os
from datetime import date, datetime
from zoneinfo import ZoneInfo

import requests
from fastapi import FastAPI
from pydantic import BaseModel, Field

try:  # run as "python chat_api/main.py" or imported as a package in tests
    from parsing import MAX_DAYS, detect_intent, looks_like_date_phrase, parse_date, parse_time, resolve_rooms
except ImportError:  # pragma: no cover
    from chat_api.parsing import MAX_DAYS, detect_intent, looks_like_date_phrase, parse_date, parse_time, resolve_rooms

CAMPUS_TZ = ZoneInfo(os.getenv("CAMPUS_TIMEZONE", "Asia/Kolkata"))
FORECAST_URL = os.getenv("FORECAST_URL", "http://127.0.0.1:5005")
_ollama = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434/api/generate")
OLLAMA_GENERATE = _ollama if _ollama.endswith("/api/generate") else _ollama.rstrip("/") + "/api/generate"
OLLAMA_BASE = OLLAMA_GENERATE[: -len("/api/generate")]
MODEL_NAME = os.getenv("OLLAMA_MODEL", "tinyllama")
USE_LLM = os.getenv("CHAT_USE_LLM", "1") not in ("0", "false", "False")
LLM_TIMEOUT = float(os.getenv("OLLAMA_TIMEOUT", "20"))
FORECAST_TIMEOUT = float(os.getenv("FORECAST_TIMEOUT", "8"))

HELP_TEXT = (
    "I can estimate how busy the campus is likely to be on a given day.\n"
    "Try:\n"
    "• What is the predicted demand on 2026-12-15?\n"
    "• How busy will tomorrow be?\n"
    "• Demand for A-101 next Monday\n"
    "Notes: the forecast is a campus-wide daily total from a model trained on synthetic data. "
    "I can't check room availability or make bookings — use Hall Availability and New Booking for that."
)

app = FastAPI(title="IntelliReserve assistant", version="2.0")


class Resource(BaseModel):
    name: str = Field(max_length=100)
    block: str | None = Field(default=None, max_length=100)
    type: str | None = Field(default=None, max_length=30)
    capacity: int | None = None


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=1000)
    resources: list[Resource] = Field(default_factory=list, max_length=5000)


def today_campus() -> date:
    return datetime.now(CAMPUS_TZ).date()


def fetch_demand(day: date) -> dict | None:
    """Daily demand from the forecasting service, or None if it is unavailable."""
    try:
        r = requests.get(f"{FORECAST_URL}/api/ai/demand", params={"date": day.isoformat()}, timeout=FORECAST_TIMEOUT)
        if r.status_code == 200:
            body = r.json()
            if isinstance(body.get("predicted_bookings"), (int, float)) and body.get("demand_level") in {"LOW", "MEDIUM", "HIGH"}:
                return body
        return None
    except (requests.RequestException, ValueError):
        return None


def llm_extract_date(message: str, today: date) -> tuple[date | None, str | None]:
    """Ask TinyLlama for a date; return (date, phrase) only if it passes validation."""
    prompt = (
        "Extract the calendar date the user is asking about. Reply with JSON only: "
        '{"phrase": "<exact words from the message that name the date, or null>", "date": "<YYYY-MM-DD or null>"}.\n'
        f"Today is {today.isoformat()} ({today.strftime('%A')}).\nMessage: {message}\nJSON:"
    )
    try:
        r = requests.post(OLLAMA_GENERATE, json={"model": MODEL_NAME, "prompt": prompt, "stream": False, "format": "json",
                                                 "options": {"temperature": 0}}, timeout=LLM_TIMEOUT)
        r.raise_for_status()
        data = json.loads(r.json().get("response", "{}"))
        phrase, raw = data.get("phrase"), data.get("date")
        if not isinstance(phrase, str) or not isinstance(raw, str) or len(phrase) < 3:
            return None, None
        if phrase.lower() not in message.lower():
            return None, None  # not grounded in the user's words
        value = datetime.strptime(raw, "%Y-%m-%d").date()
        if abs((value - today).days) > MAX_DAYS:
            return None, None
        return value, phrase
    except (requests.RequestException, ValueError, TypeError, AttributeError):
        return None, None


def describe_rooms(rooms) -> list[str]:
    lines = []
    if rooms.halls:
        names = ", ".join(f"{h['name']}" + (f" ({h['block']})" if h.get("block") else "") for h in rooms.halls[:5])
        lines.append(f"Room{'s' if len(rooms.halls) > 1 else ''} mentioned: {names}. The model has no room-level data, "
                     "so this is the campus-wide figure, not that room's availability.")
    if rooms.block:
        lines.append(f"Block mentioned: {rooms.block}. The figure is campus-wide; the model does not forecast individual blocks.")
    return lines


def unknown_room_reply(rooms, resources) -> str | None:
    problems = []
    if rooms.unknown_halls:
        problems.append(f"I couldn't find a room named {', '.join(dict.fromkeys(rooms.unknown_halls))}.")
    if rooms.unknown_block:
        blocks = sorted({r.block for r in resources if r.block})
        problems.append(f"There is no \"{rooms.unknown_block}\"." + (f" Blocks: {', '.join(blocks)}." if blocks else ""))
    if not problems:
        return None
    examples = ", ".join(r.name for r in resources[:3])
    hint = f" Room names look like {examples}." if examples else " (The room list is not available right now.)"
    return " ".join(problems) + hint


def answer(message: str, resources: list[Resource], today: date | None = None) -> dict:
    today = today or today_campus()
    text = message.strip()
    intent = detect_intent(text)
    res_dicts = [r.model_dump() for r in resources]
    out = {"intent": intent, "date": None, "halls": [], "block": None, "demand": None, "llm_used": False, "suggested_date": None}

    if intent == "greeting":
        return {**out, "reply": "Hello! " + HELP_TEXT}
    if intent == "thanks":
        return {**out, "reply": "You're welcome. Ask me about expected demand on any date."}
    if intent == "help":
        return {**out, "reply": HELP_TEXT}

    rooms = resolve_rooms(text, res_dicts)
    out["halls"] = [h["name"] for h in rooms.halls]
    out["block"] = rooms.block
    parsed = parse_date(text, today)
    time_str = parse_time(text)

    preface = []
    if intent == "booking_action":
        preface.append("I can't create, approve or cancel bookings. Use New Booking (coordinators) or Booking Approvals (admins).")
    if intent == "availability":
        preface.append("I can't check live availability — use the Hall Availability page. "
                       "A demand forecast is not the same as availability.")

    bad_rooms = unknown_room_reply(rooms, resources)
    if bad_rooms:
        return {**out, "reply": "\n".join(preface + [bad_rooms])}
    if parsed.error:
        return {**out, "reply": "\n".join(preface + [parsed.error])}

    day = parsed.value
    if day is None and intent in ("demand", "unknown", "availability") and USE_LLM and looks_like_date_phrase(text):
        guess, phrase = llm_extract_date(text, today)
        out["llm_used"] = True
        if guess:
            # Never forecast on an LLM-derived date: small models get dates wrong (in testing
            # TinyLlama mapped "christmas day" to today). Ask the user to confirm instead.
            out["suggested_date"] = guess.isoformat()
            return {**out, "reply": "\n".join(preface + [
                f"Did you mean {guess.strftime('%A, %d %B %Y')} for \"{phrase}\"? "
                f"If so, ask again with the date, e.g. \"demand on {guess.isoformat()}\"."])}

    wants_forecast = intent == "demand" or (day is not None and intent in ("unknown", "availability", "booking_action"))
    if not wants_forecast:
        if preface:
            return {**out, "reply": "\n".join(preface)}
        return {**out, "reply": "I'm not sure what you're asking. " + HELP_TEXT}
    if day is None:
        return {**out, "reply": "\n".join(preface + ["Which date should I check? For example \"2026-12-15\", \"15 December 2026\" or \"tomorrow\"."])}
    if abs((day - today).days) > MAX_DAYS:
        return {**out, "reply": "\n".join(preface + ["I can only estimate demand within one year of today."])}

    out["date"] = day.isoformat()
    demand = fetch_demand(day)
    if demand is None:
        return {**out, "reply": "\n".join(preface + [
            f"I couldn't get a forecast for {day.strftime('%A, %d %B %Y')}: the forecasting service is unavailable. Please try again later."])}
    out["demand"] = {k: demand.get(k) for k in ("predicted_bookings", "demand_level", "thresholds")}
    t = demand.get("thresholds") or {}
    lines = preface + [
        f"Forecast for {day.strftime('%A, %d %B %Y')} (campus-wide):",
        f"• Expected bookings: about {round(demand['predicted_bookings'])} → {demand['demand_level']} demand",
    ]
    if t.get("low_below") is not None and t.get("high_at_or_above") is not None:
        lines.append(f"  (LOW < {t['low_below']:g}, HIGH ≥ {t['high_at_or_above']:g} bookings/day)")
    lines += [f"• {line}" for line in describe_rooms(rooms)]
    if time_str:
        lines.append(f"• Time {time_str} noted, but the model predicts whole days only.")
    if day < today:
        lines.append("• That date is in the past; this is the model's estimate, not what actually happened.")
    lines.append("Experimental estimate from a model trained on synthetic data.")
    return {**out, "reply": "\n".join(lines)}


@app.post("/chat")
def chat_endpoint(request: ChatRequest):
    return answer(request.message, request.resources)


@app.get("/health")
def health():
    status = {"status": "ok", "llm_enabled": USE_LLM, "model": MODEL_NAME}
    try:
        tags = requests.get(f"{OLLAMA_BASE}/api/tags", timeout=1.5).json()
        names = [m.get("name", "") for m in tags.get("models", [])]
        status["ollama"] = {"reachable": True, "model_available": any(n.split(":")[0] == MODEL_NAME for n in names)}
    except (requests.RequestException, ValueError):
        status["ollama"] = {"reachable": False, "model_available": False}
    try:
        status["forecast"] = {"reachable": requests.get(f"{FORECAST_URL}/health", timeout=1.5).status_code == 200}
    except requests.RequestException:
        status["forecast"] = {"reachable": False}
    if not status["forecast"]["reachable"]:
        status["status"] = "degraded"
    return status


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=int(os.getenv("CHAT_PORT", "8001")))
