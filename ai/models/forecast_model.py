"""Load the trained forecaster and produce aggregate daily predictions.

The model is cached in memory and reloaded only when the file changes. It is
stored as JSON (prophet.serialize) rather than pickle, so loading it cannot
execute arbitrary code.
"""
import json
import os
import threading
from datetime import date, timedelta

import pandas as pd

MODEL_DIR = os.environ.get("FORECAST_MODEL_DIR", os.path.dirname(os.path.abspath(__file__)))
MAX_HORIZON_DAYS = 366


class ModelUnavailable(RuntimeError):
    """The model file or its metadata is missing or unreadable."""


_lock = threading.Lock()
_cache = {"mtime": None, "model": None, "metadata": None}


def _paths(model_dir=None):
    d = model_dir or MODEL_DIR
    return os.path.join(d, "prophet_model.json"), os.path.join(d, "model_metadata.json")


def load(model_dir=None):
    """Return (model, metadata); raises ModelUnavailable with a helpful message."""
    model_path, meta_path = _paths(model_dir)
    if not os.path.exists(model_path) or not os.path.exists(meta_path):
        raise ModelUnavailable("Forecast model not trained. Run prepare_dataset.py and train_model.py (see SETUP.md).")
    mtime = (os.path.getmtime(model_path), os.path.getmtime(meta_path), model_dir or MODEL_DIR)
    with _lock:
        if _cache["mtime"] != mtime:
            try:
                from prophet.serialize import model_from_json
                with open(model_path, encoding="utf-8") as f:
                    model = model_from_json(f.read())
                with open(meta_path, encoding="utf-8") as f:
                    metadata = json.load(f)
            except Exception as err:  # corrupt or incompatible file
                raise ModelUnavailable(f"Could not load forecast model: {err}") from err
            _cache.update(mtime=mtime, model=model, metadata=metadata)
        return _cache["model"], _cache["metadata"]


def get_forecast(start_date: date, periods: int = 30, model_dir=None) -> pd.DataFrame:
    """Predicted campus-wide bookings for `periods` consecutive days (ds, predicted_demand)."""
    if not 1 <= periods <= MAX_HORIZON_DAYS:
        raise ValueError(f"periods must be between 1 and {MAX_HORIZON_DAYS}")
    model, _ = load(model_dir)
    days = pd.DataFrame({"ds": pd.to_datetime([start_date + timedelta(days=i) for i in range(periods)])})
    forecast = model.predict(days)
    result = forecast[["ds", "yhat"]].rename(columns={"yhat": "predicted_demand"})
    result["predicted_demand"] = result["predicted_demand"].clip(lower=0)
    return result


def predict_day(day: date, model_dir=None) -> float:
    return float(get_forecast(day, 1, model_dir)["predicted_demand"].iloc[0])


def metadata(model_dir=None) -> dict:
    return load(model_dir)[1]
