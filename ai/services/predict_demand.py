"""CLI: print the next 30 days of the aggregate (campus-wide) daily forecast as JSON.

Trained on SYNTHETIC data — experimental. Usage: python ai/services/predict_demand.py [--days N]
"""
import argparse
import json
import os
import sys
from datetime import date

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from models import forecast_model  # noqa: E402
from services.demand_service import classify  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--days", type=int, default=30)
    args = parser.parse_args(argv)
    try:
        meta = forecast_model.metadata()
        frame = forecast_model.get_forecast(date.today(), args.days)
    except (forecast_model.ModelUnavailable, ValueError) as err:
        print(json.dumps({"error": str(err)}))
        return 1
    print(json.dumps({
        "data_source": meta.get("data_source"),
        "forecast": [{"date": r.ds.strftime("%Y-%m-%d"), "predicted_bookings": int(round(r.predicted_demand)),
                      "level": classify(r.predicted_demand, meta["thresholds"])} for r in frame.itertuples()],
    }, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
