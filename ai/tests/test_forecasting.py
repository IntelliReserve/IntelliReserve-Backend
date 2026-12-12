"""Tests for the synthetic-data forecasting pipeline and its HTTP service."""
import json
from datetime import date, timedelta

import numpy as np
import pandas as pd
import pytest

from dataset import extract_bookings
from models import forecast_model, prepare_dataset, train_model
from routes import ai_routes
from services.demand_service import classify


def synthetic_frame(days=140, start="2026-01-05"):
    """Deterministic weekly pattern: Mon–Thu 30, Fri 20, Sat 10, Sun 0."""
    ds = pd.date_range(start, periods=days, freq="D")
    pattern = {0: 30, 1: 30, 2: 30, 3: 30, 4: 20, 5: 10, 6: 0}
    return pd.DataFrame({"ds": ds, "y": [pattern[d.weekday()] for d in ds]})


# ---------- data preparation ----------

def test_daily_counts_fills_zero_days():
    bookings = pd.DataFrame({"date": ["2026-01-05", "2026-01-05", "2026-01-07"]})
    frame = prepare_dataset.daily_counts(bookings)
    assert list(frame["ds"].dt.strftime("%Y-%m-%d")) == ["2026-01-05", "2026-01-06", "2026-01-07"]
    assert list(frame["y"]) == [2, 0, 1]


def test_daily_counts_empty():
    assert prepare_dataset.daily_counts(pd.DataFrame({"date": []})).empty


def test_generator_is_reproducible_and_has_empty_sundays():
    import random
    random.seed(7)
    a, _ = extract_bookings.generate_dataset(date(2026, 6, 30), days=60)
    random.seed(7)
    b, _ = extract_bookings.generate_dataset(date(2026, 6, 30), days=60)
    assert [r["date"] for r in a] == [r["date"] for r in b]
    assert all(date.fromisoformat(r["date"]).weekday() != 6 for r in a)
    assert max(r["date"] for r in a) <= "2026-06-30"


def test_missing_history_raises(tmp_path):
    with pytest.raises(FileNotFoundError):
        prepare_dataset.prepare_data(str(tmp_path / "missing.csv"), str(tmp_path / "out.csv"))


# ---------- evaluation methodology ----------

def test_chronological_split_has_no_leakage():
    frame = synthetic_frame(120).sample(frac=1, random_state=1)  # shuffled input
    train, test = train_model.chronological_split(frame, 28)
    assert len(test) == 28 and len(train) == 92
    assert train["ds"].max() < test["ds"].min()


def test_split_requires_enough_history():
    with pytest.raises(ValueError):
        train_model.chronological_split(synthetic_frame(40), 28)


def test_metrics_and_seasonal_naive():
    assert train_model.mae([1, 2, 3], [1, 2, 5]) == pytest.approx(2 / 3)
    assert train_model.rmse([0, 0], [3, 4]) == pytest.approx(np.sqrt(12.5))
    frame = synthetic_frame(21)
    assert list(train_model.seasonal_naive(frame, 9)) == list(frame["y"].iloc[-7:]) + list(frame["y"].iloc[-7:-5])


def test_thresholds_are_percentiles_and_ordered():
    t = train_model.thresholds_from(list(range(101)))
    assert t["low_below"] == 33 and t["high_at_or_above"] == 80
    assert t["low_below"] <= t["high_at_or_above"]


@pytest.mark.parametrize("value,level", [(0, "LOW"), (10.99, "LOW"), (11, "MEDIUM"), (29.9, "MEDIUM"), (30, "HIGH"), (45, "HIGH"), (None, "UNKNOWN")])
def test_classify_boundaries(value, level):
    assert classify(value, {"low_below": 11, "high_at_or_above": 30}) == level


# ---------- training end to end (real Prophet, small data) ----------

@pytest.fixture(scope="module")
def trained_dir(tmp_path_factory):
    d = tmp_path_factory.mktemp("model")
    csv = d / "prophet_dataset.csv"
    synthetic_frame(140).to_csv(csv, index=False)
    meta = train_model.train(str(csv), str(d), holdout_days=28)
    return d, meta


def test_training_writes_json_model_and_metadata(trained_dir):
    d, meta = trained_dir
    assert (d / "prophet_model.json").exists() and (d / "model_metadata.json").exists()
    assert not list(d.glob("*.pkl"))
    saved = json.loads((d / "model_metadata.json").read_text())
    assert saved["data_source"] == "synthetic"
    ev = saved["evaluation"]
    assert set(ev) >= {"prophet", "seasonal_naive", "training_mean", "train_range", "test_range"}
    assert ev["train_range"][1] < ev["test_range"][0]
    # On a perfectly weekly series Prophet should beat the training-mean baseline.
    assert ev["prophet"]["mae"] < ev["training_mean"]["mae"]


def test_forecast_learns_weekly_pattern(trained_dir):
    d, _ = trained_dir
    monday = date(2026, 6, 1)
    frame = forecast_model.get_forecast(monday, 7, str(d))
    values = frame["predicted_demand"].tolist()
    assert len(values) == 7 and min(values) >= 0
    assert values[0] > values[6] + 15  # Monday clearly above Sunday


def test_forecast_rejects_bad_horizon(trained_dir):
    d, _ = trained_dir
    with pytest.raises(ValueError):
        forecast_model.get_forecast(date(2026, 6, 1), 0, str(d))


# ---------- HTTP service ----------

@pytest.fixture()
def client(trained_dir, tmp_path):
    d, _ = trained_dir
    history = tmp_path / "bookings_history.csv"
    pd.DataFrame({"date": ["2026-01-05", "2026-01-06", "2026-02-02"]}).to_csv(history, index=False)
    return ai_routes.create_app(str(d), str(history)).test_client()


def test_demand_endpoint(client):
    day = (ai_routes.today_campus() + timedelta(days=3)).isoformat()
    body = client.get(f"/api/ai/demand?date={day}").get_json()
    assert body["demand_level"] in {"LOW", "MEDIUM", "HIGH"}
    assert body["data_source"] == "synthetic" and "SYNTHETIC" in body["disclaimer"]
    assert body["scope"] == "campus-wide daily total"
    legacy = client.get(f"/api/ai/demand?hall_id=A-101&datetime={day}T10:00").get_json()
    assert legacy["predicted_bookings"] == body["predicted_bookings"]  # time and hall do not change a daily forecast


@pytest.mark.parametrize("query", ["", "?date=2026-02-30", "?date=15-12-2026", "?date=2099-01-01"])
def test_demand_validation(client, query):
    assert client.get(f"/api/ai/demand{query}").status_code == 400


def test_forecast_endpoint(client):
    body = client.get("/api/ai/forecast?days=10").get_json()
    assert len(body["forecast"]) == 10 and body["data_source"] == "synthetic"
    assert {"low_below", "high_at_or_above"} <= set(body["thresholds"])
    assert client.get("/api/ai/forecast?days=0").status_code == 400
    assert client.get("/api/ai/forecast?days=abc").status_code == 400


def test_history_is_labelled_synthetic(client):
    body = client.get("/api/ai/history").get_json()
    assert body["data_source"] == "synthetic"
    assert body["months"] == [{"month": "2026-01", "bookings": 2}, {"month": "2026-02", "bookings": 1}]


def test_missing_model_is_graceful(tmp_path):
    c = ai_routes.create_app(str(tmp_path), str(tmp_path / "none.csv")).test_client()
    assert c.get("/health").get_json() == {"status": "degraded", "model_available": False, "error": pytest.approx(c.get("/health").get_json()["error"])}
    r = c.get("/api/ai/forecast")
    assert r.status_code == 503 and "not trained" in r.get_json()["error"]
    assert c.get(f"/api/ai/demand?date={ai_routes.today_campus().isoformat()}").status_code == 503
    assert c.get("/api/ai/history").get_json()["months"] == []
