"""Aggregate the (synthetic) booking history into one row per calendar day for Prophet.

Every day in the covered range appears, including days with zero bookings
(e.g. Sundays). The original version only emitted days that had bookings, so
the model never saw a zero and could not learn that Sundays are empty.
"""
import os

import pandas as pd

BASE = os.path.dirname(os.path.abspath(__file__))
INPUT_FILE = os.path.join(BASE, "..", "dataset", "bookings_history.csv")
OUTPUT_FILE = os.path.join(BASE, "prophet_dataset.csv")


def daily_counts(bookings: pd.DataFrame) -> pd.DataFrame:
    """Return a ds/y frame with one row per day from the first to the last booking date."""
    if bookings.empty or "date" not in bookings.columns:
        return pd.DataFrame({"ds": pd.Series(dtype="datetime64[ns]"), "y": pd.Series(dtype="int64")})
    days = pd.to_datetime(bookings["date"], format="%Y-%m-%d")
    counts = days.value_counts().sort_index()
    full_range = pd.date_range(counts.index.min(), counts.index.max(), freq="D")
    counts = counts.reindex(full_range, fill_value=0)
    return pd.DataFrame({"ds": full_range, "y": counts.values.astype("int64")})


def prepare_data(input_file=INPUT_FILE, output_file=OUTPUT_FILE):
    if not os.path.exists(input_file):
        raise FileNotFoundError(f"Synthetic history not found: {input_file}. Run ai/dataset/extract_bookings.py first.")
    frame = daily_counts(pd.read_csv(input_file))
    if frame.empty:
        raise ValueError("The booking history is empty.")
    frame.to_csv(output_file, index=False, date_format="%Y-%m-%d")
    zero_days = int((frame["y"] == 0).sum())
    print(f"Prepared {len(frame)} daily rows ({zero_days} zero-booking days) -> {output_file}")
    return frame


if __name__ == "__main__":
    prepare_data()
