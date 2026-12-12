from datetime import date

import pytest
from fastapi.testclient import TestClient

import main

TODAY = date(2026, 12, 12)
ROOMS = [
    {"name": "A-101", "block": "Academic Block 1", "type": "classroom", "capacity": 60},
    {"name": "A-102", "block": "Academic Block 1", "type": "classroom", "capacity": 60},
    {"name": "A-101-B2", "block": "Academic Block 2", "type": "classroom", "capacity": 60},
]
DEMAND = {"predicted_bookings": 26.4, "demand_level": "MEDIUM", "thresholds": {"low_below": 11.0, "high_at_or_above": 30.0}}


@pytest.fixture(autouse=True)
def fixed_world(monkeypatch):
    calls = {"forecast": [], "llm": 0}
    monkeypatch.setattr(main, "today_campus", lambda: TODAY)

    def fake_demand(day):
        calls["forecast"].append(day)
        return DEMAND

    def fake_llm(message, today):
        calls["llm"] += 1
        return None, None

    monkeypatch.setattr(main, "fetch_demand", fake_demand)
    monkeypatch.setattr(main, "llm_extract_date", fake_llm)
    return calls


client = TestClient(main.app)


def chat(message, rooms=ROOMS):
    r = client.post("/chat", json={"message": message, "resources": rooms})
    assert r.status_code == 200
    return r.json()


def test_greeting_gets_help_not_a_demand_question(fixed_world):
    body = chat("Hello")
    assert body["intent"] == "greeting" and "demand" in body["reply"].lower()
    assert "provide the time" not in body["reply"]
    assert fixed_world["forecast"] == []


def test_full_date_is_preserved_and_no_block_assumed(fixed_world):
    body = chat("What is the predicted hall demand on December 15, 2026 at 10 AM?")
    assert body["date"] == "2026-12-15"
    assert "Tuesday, 15 December 2026" in body["reply"]
    assert body["block"] is None and body["halls"] == []
    assert "Block A" not in body["reply"] and "Hall A1" not in body["reply"]
    assert "MEDIUM" in body["reply"] and "about 26" in body["reply"]
    assert "10:00 noted" in body["reply"]
    assert fixed_world["forecast"] == [date(2026, 12, 15)]


def test_block_is_treated_as_a_block(fixed_world):
    body = chat("Predict hall demand for Academic Block 1 on 2026-12-15 at 10:00 AM.")
    assert body["block"] == "Academic Block 1" and body["halls"] == []
    assert "Block mentioned: Academic Block 1" in body["reply"]
    assert "Hall: Academic Block 1" not in body["reply"]


def test_valid_hall_is_resolved_and_not_called_availability(fixed_world):
    body = chat("demand for a101 tomorrow")
    assert body["halls"] == ["A-101"] and body["date"] == "2026-12-13"
    assert "not that room's availability" in body["reply"]


def test_unknown_hall_is_rejected_without_forecast(fixed_world):
    body = chat("demand for Hall A1 on 2026-12-15")
    assert "couldn't find a room named A1" in body["reply"]
    assert "A-101" in body["reply"]  # suggests real names
    assert fixed_world["forecast"] == []


def test_missing_date_asks_instead_of_assuming_today(fixed_world):
    body = chat("How busy will A-101 be?")
    assert "Which date" in body["reply"] and body["date"] is None
    assert fixed_world["forecast"] == []


def test_llm_fallback_only_for_date_like_text(fixed_world):
    chat("How busy will it be?")
    assert fixed_world["llm"] == 0
    body = chat("How busy will it be during diwali week?")
    assert fixed_world["llm"] == 1 and body["llm_used"] is True and "Which date" in body["reply"]
    assert fixed_world["forecast"] == []


def test_llm_date_is_only_suggested_never_forecast(fixed_world, monkeypatch):
    monkeypatch.setattr(main, "llm_extract_date", lambda m, t: (date(2027, 11, 8), "diwali"))
    body = chat("How busy will it be on diwali?")
    assert body["suggested_date"] == "2027-11-08" and body["date"] is None
    assert "Did you mean Monday, 08 November 2027" in body["reply"]
    assert fixed_world["forecast"] == []  # no forecast from an LLM-derived date


def test_fixed_holiday_is_deterministic(fixed_world):
    body = chat("How busy will it be on christmas day?")
    assert body["date"] == "2026-12-25" and body["llm_used"] is False
    assert fixed_world["llm"] == 0


def test_invalid_and_ambiguous_dates(fixed_world):
    assert "not a valid date" in chat("demand on 2026-02-30")["reply"]
    assert "ambiguous" in chat("demand on 12/11/2026")["reply"]
    assert "within one year" in chat("demand on 2030-01-01")["reply"]
    assert fixed_world["forecast"] == []


def test_no_availability_or_booking_claims(fixed_world):
    a = chat("Is A-101 available tomorrow?")
    assert "can't check live availability" in a["reply"] and "not the same as availability" in a["reply"]
    b = chat("Book A-101 for tomorrow")
    assert "can't create" in b["reply"]
    assert "booked successfully" not in (a["reply"] + b["reply"]).lower()


def test_forecast_service_unavailable(monkeypatch):
    monkeypatch.setattr(main, "fetch_demand", lambda day: None)
    body = chat("demand tomorrow")
    assert "forecasting service is unavailable" in body["reply"] and body["demand"] is None


def test_forecast_numbers_come_from_the_service(monkeypatch):
    monkeypatch.setattr(main, "fetch_demand", lambda day: {**DEMAND, "predicted_bookings": 31.6, "demand_level": "HIGH"})
    body = chat("demand on 2026-12-15")
    assert body["demand"]["demand_level"] == "HIGH" and "about 32 → HIGH" in body["reply"]


def test_request_validation():
    assert client.post("/chat", json={"message": ""}).status_code == 422
    assert client.post("/chat", json={"message": "x" * 1001}).status_code == 422
    assert client.post("/chat", json={}).status_code == 422


def test_without_room_list_unknown_room_is_still_not_invented(fixed_world):
    body = chat("demand for A-101 tomorrow", rooms=[])
    assert "couldn't find a room named A-101" in body["reply"]


# ---- the real HTTP helpers, against unreachable services ----

def test_real_fetch_demand_handles_connection_errors(monkeypatch):
    monkeypatch.undo()
    monkeypatch.setattr(main, "FORECAST_URL", "http://127.0.0.1:9")
    monkeypatch.setattr(main, "FORECAST_TIMEOUT", 1)
    assert main.fetch_demand(TODAY) is None


def test_real_llm_validation(monkeypatch):
    monkeypatch.undo()

    class Resp:
        def __init__(self, payload):
            self.payload = payload

        def raise_for_status(self):
            pass

        def json(self):
            return {"response": self.payload}

    monkeypatch.setattr(main.requests, "post", lambda *a, **k: Resp('{"phrase": "christmas", "date": "2026-12-25"}'))
    assert main.llm_extract_date("busy at christmas?", TODAY) == (date(2026, 12, 25), "christmas")
    # Hallucinated phrase not present in the message -> discarded
    monkeypatch.setattr(main.requests, "post", lambda *a, **k: Resp('{"phrase": "new year", "date": "2027-01-01"}'))
    assert main.llm_extract_date("busy at christmas?", TODAY) == (None, None)
    # Garbage -> discarded
    monkeypatch.setattr(main.requests, "post", lambda *a, **k: Resp("not json"))
    assert main.llm_extract_date("busy at christmas?", TODAY) == (None, None)


def test_health_reports_unreachable_dependencies(monkeypatch):
    monkeypatch.undo()
    monkeypatch.setattr(main, "OLLAMA_BASE", "http://127.0.0.1:9")
    monkeypatch.setattr(main, "FORECAST_URL", "http://127.0.0.1:9")
    body = client.get("/health").json()
    assert body["status"] == "degraded"
    assert body["ollama"] == {"reachable": False, "model_available": False}
