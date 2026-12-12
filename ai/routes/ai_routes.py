"""Forecasting HTTP service (Flask, 127.0.0.1:5005). Optional: booking works without it.

Every response that contains predictions says the model was trained on
SYNTHETIC data and predicts a campus-wide DAILY total (not rooms, not hours).

Endpoints
  GET /health                       status + whether a model is loaded
  GET /api/ai/model-info            metadata, thresholds and holdout metrics
  GET /api/ai/demand?date=YYYY-MM-DD   (legacy: datetime=YYYY-MM-DDTHH:MM; the time is ignored)
  GET /api/ai/forecast?days=1..90   daily forecast starting today (campus timezone)
  GET /api/ai/forecast-yearly       12 monthly totals of the daily forecast
  GET /api/ai/history               SYNTHETIC history aggregated by month
"""
import os
import sys
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pandas as pd
from flask import Flask, jsonify, request

AI_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.append(AI_DIR)

from models import forecast_model  # noqa: E402
from models.forecast_model import ModelUnavailable  # noqa: E402
from services.demand_service import classify, get_demand_for_date  # noqa: E402

CAMPUS_TZ = ZoneInfo(os.environ.get("CAMPUS_TIMEZONE", "Asia/Kolkata"))
HISTORY_CSV = os.path.join(AI_DIR, "dataset", "bookings_history.csv")
DISCLAIMER = ("Experimental forecast from a model trained on SYNTHETIC data. "
              "It predicts the campus-wide number of bookings per day, not room availability.")
MAX_DAYS_AHEAD = 366


def today_campus() -> date:
    return datetime.now(CAMPUS_TZ).date()


def parse_day(raw):
    """Accept YYYY-MM-DD (or an ISO datetime, whose time part is ignored)."""
    if not raw or not isinstance(raw, str) or len(raw) > 32:
        raise ValueError("date is required (YYYY-MM-DD)")
    try:
        return datetime.strptime(raw[:10], "%Y-%m-%d").date()
    except ValueError as err:
        raise ValueError("Invalid date. Use YYYY-MM-DD, e.g. 2026-12-15") from err


def create_app(model_dir=None, history_csv=HISTORY_CSV):
    app = Flask(__name__)

    def unavailable(err):
        return jsonify({"error": str(err), "model_available": False}), 503

    @app.get("/health")
    def health():
        try:
            meta = forecast_model.metadata(model_dir)
            return jsonify({"status": "ok", "model_available": True, "data_source": meta.get("data_source"), "trained_at": meta.get("trained_at")})
        except ModelUnavailable as err:
            return jsonify({"status": "degraded", "model_available": False, "error": str(err)})

    @app.get("/api/ai/model-info")
    def model_info():
        try:
            return jsonify({**forecast_model.metadata(model_dir), "disclaimer": DISCLAIMER})
        except ModelUnavailable as err:
            return unavailable(err)

    @app.get("/api/ai/demand")
    def demand():
        try:
            day = parse_day(request.args.get("date") or request.args.get("datetime"))
        except ValueError as err:
            return jsonify({"error": str(err)}), 400
        today = today_campus()
        if day < today - timedelta(days=MAX_DAYS_AHEAD) or day > today + timedelta(days=MAX_DAYS_AHEAD):
            return jsonify({"error": f"date must be within {MAX_DAYS_AHEAD} days of today"}), 400
        try:
            result = get_demand_for_date(day, model_dir)
        except ModelUnavailable as err:
            return unavailable(err)
        return jsonify({**result, "disclaimer": DISCLAIMER})

    @app.get("/api/ai/forecast")
    def forecast():
        raw = request.args.get("days", "30")
        if not raw.isdigit() or not 1 <= int(raw) <= 90:
            return jsonify({"error": "days must be an integer between 1 and 90"}), 400
        try:
            meta = forecast_model.metadata(model_dir)
            frame = forecast_model.get_forecast(today_campus(), int(raw), model_dir)
        except ModelUnavailable as err:
            return unavailable(err)
        rows = [{
            "date": row.ds.strftime("%Y-%m-%d"),
            "predicted_bookings": int(round(row.predicted_demand)),
            "level": classify(row.predicted_demand, meta["thresholds"]),
        } for row in frame.itertuples()]
        return jsonify({
            "data_source": meta.get("data_source", "unknown"),
            "scope": "campus-wide daily total",
            "thresholds": meta["thresholds"],
            "evaluation": meta.get("evaluation"),
            "disclaimer": DISCLAIMER,
            "forecast": rows,
        })

    @app.get("/api/ai/forecast-yearly")
    def forecast_yearly():
        try:
            meta = forecast_model.metadata(model_dir)
            frame = forecast_model.get_forecast(today_campus(), 365, model_dir)
        except ModelUnavailable as err:
            return unavailable(err)
        frame["month"] = frame["ds"].dt.strftime("%Y-%m")
        monthly = frame.groupby("month", as_index=False)["predicted_demand"].sum()
        return jsonify({
            "data_source": meta.get("data_source", "unknown"),
            "disclaimer": DISCLAIMER + " Yearly seasonality is not modelled (only about one year of data).",
            "forecast": [{"month": r.month, "predicted_bookings": int(round(r.predicted_demand))} for r in monthly.itertuples()],
        })

    @app.get("/api/ai/history")
    def history():
        if not os.path.exists(history_csv):
            return jsonify({"data_source": "synthetic", "months": [], "note": "No synthetic history generated yet."})
        frame = pd.read_csv(history_csv, usecols=["date"])
        months = pd.to_datetime(frame["date"], format="%Y-%m-%d").dt.strftime("%Y-%m").value_counts().sort_index()
        return jsonify({
            "data_source": "synthetic",
            "note": "Randomly generated demo data used to train the model; not real campus history.",
            "months": [{"month": m, "bookings": int(c)} for m, c in months.items()],
        })

    return app


app = create_app()

if __name__ == "__main__":
    # Local, private service: bind to loopback only.
    app.run(host="127.0.0.1", port=int(os.environ.get("FORECAST_PORT", "5005")))
