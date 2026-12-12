"""CLI: aggregate demand level for one date.

The model predicts the campus-wide number of bookings per DAY. It has no
room-level or hour-level information, so --hall and --time are accepted only
for backward compatibility and do not change the result. (The previous version
multiplied the campus total by invented per-wing weights; that produced
room-level numbers with no basis in the data and was removed.)

Usage: python ai/services/predict_single_demand.py --date 2026-12-15
"""
import argparse
import json
import os
import sys
from datetime import date, datetime

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from models.forecast_model import ModelUnavailable  # noqa: E402
from services.demand_service import get_demand_for_date  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description="Aggregate daily demand level for one date (synthetic-data model).")
    parser.add_argument("--date", default=date.today().isoformat(), help="YYYY-MM-DD")
    parser.add_argument("--time", default=None, help="ignored (daily model)")
    parser.add_argument("--hall", default=None, help="ignored (no room-level model)")
    args = parser.parse_args(argv)
    try:
        day = datetime.strptime(args.date, "%Y-%m-%d").date()
        result = get_demand_for_date(day)
    except ValueError:
        print(json.dumps({"error": "Invalid date. Use YYYY-MM-DD."}))
        return 1
    except ModelUnavailable as err:
        print(json.dumps({"error": str(err)}))
        return 1
    if args.hall or args.time:
        result["note"] = "hall/time ignored: the model only predicts campus-wide daily totals"
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
