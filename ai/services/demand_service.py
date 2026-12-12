"""Convert a predicted daily booking count into an explainable demand level.

Thresholds come from the model metadata (percentiles of the training data):
  LOW     predicted <  low_below          (quietest third of historical days)
  HIGH    predicted >= high_at_or_above   (busiest 20 % of historical days)
  MEDIUM  otherwise

The previous version clipped the predicted COUNT (≈10–30 bookings) into [0, 1]
and called anything above 0.7 HIGH, so nearly every weekday was "HIGH".
"""
import os
import sys

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from models import forecast_model  # noqa: E402


def classify(predicted: float, thresholds: dict) -> str:
    if predicted is None:
        return "UNKNOWN"
    if predicted >= thresholds["high_at_or_above"]:
        return "HIGH"
    if predicted < thresholds["low_below"]:
        return "LOW"
    return "MEDIUM"


def get_demand_for_date(day, model_dir=None) -> dict:
    """Aggregate (campus-wide) demand for one calendar day. Raises ModelUnavailable."""
    meta = forecast_model.metadata(model_dir)
    predicted = forecast_model.predict_day(day, model_dir)
    return {
        "date": day.isoformat(),
        "predicted_bookings": round(predicted, 1),
        "demand_level": classify(predicted, meta["thresholds"]),
        "thresholds": meta["thresholds"],
        "scope": "campus-wide daily total",
        "data_source": meta.get("data_source", "unknown"),
    }
