"""Generate a SYNTHETIC booking history for demos and model development.

IMPORTANT: the output is randomly generated from hand-written rules (weekly
pattern, exam/holiday months, festival weeks, event spikes). It is NOT data from
any real campus, and models trained on it say nothing about real-world demand.

Rules (per generated day):
  * week type: HIGH 30 %, NORMAL 50 %, LOW 20 %; Sunday always 0
  * Mon–Thu / Fri / Sat count ranges depend on the week type
  * April & November +20 % (exams); May & December −40 % (holidays)
  * ~4 % of weeks are festival weeks (−50 %); an event spike (+40 %) every 20–30 days

Usage:
  python ai/dataset/extract_bookings.py                    # 365 days ending today
  python ai/dataset/extract_bookings.py --end-date 2026-12-12 --seed 42
"""
import argparse
import csv
import os
import random
import uuid
from datetime import date, datetime, timedelta

OUTPUT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bookings_history.csv")
FIELDNAMES = ["booking_id", "hall_id", "building", "floor", "date", "start_time", "end_time", "department"]


def get_week_type():
    r = random.random()
    if r < 0.30:
        return "HIGH"
    if r < 0.80:
        return "NORMAL"
    return "LOW"


def get_daily_booking_count(week_type, weekday):
    """weekday: 0=Monday … 6=Sunday."""
    if weekday == 6:
        return 0
    if week_type == "HIGH":
        if weekday <= 3:
            return random.randint(30, 40)
        if weekday == 4:
            return random.randint(20, 25)
        return random.randint(10, 15)
    if week_type == "NORMAL":
        if weekday <= 3:
            return random.randint(20, 30)
        if weekday == 4:
            return random.randint(10, 20)
        return random.randint(5, 10)
    if weekday <= 3:
        return random.randint(10, 15)
    if weekday == 4:
        return random.randint(5, 10)
    return random.randint(0, 5)


def apply_monthly_variation(count, date_obj):
    if date_obj.month in (4, 11):  # exams
        return int(count * 1.20)
    if date_obj.month in (5, 12):  # holidays
        return int(count * 0.60)
    return count


def get_time_slot():
    slots = [("09:00", "10:00"), ("10:00", "11:00"), ("11:00", "12:00"), ("12:00", "13:00"), ("14:00", "15:00"), ("15:00", "16:00")]
    weights = [0.15, 0.30, 0.25, 0.10, 0.15, 0.05]
    return random.choices(slots, weights=weights, k=1)[0]


def get_hall():
    """Synthetic hall labels (e.g. AB1-A104). They do NOT correspond to the rooms in MongoDB."""
    wing = random.choices(["A", "B", "C", "D"], weights=[0.30, 0.25, 0.25, 0.20], k=1)[0]
    building = "AB1" if wing in ("A", "B") else ("AB2" if wing == "C" else "AB3")
    floor = random.choice([1, 2, 3])
    room_num = random.randint(1, 5)
    return f"{building}-{wing}{floor}0{room_num}", building, floor


def get_department():
    deps = ["CSE", "ECE", "IT", "EEE", "MECH", "CIVIL", "MBA"]
    return random.choices(deps, weights=[0.25, 0.20, 0.15, 0.10, 0.10, 0.10, 0.10], k=1)[0]


def generate_dataset(end_date=None, days=365):
    end_date = end_date or date.today()
    current = end_date - timedelta(days=days)
    while current.weekday() != 0:  # start on a Monday so weeks are whole
        current -= timedelta(days=1)

    dataset, counts = [], {"HIGH": 0, "NORMAL": 0, "LOW": 0}
    days_since_event = 0
    while current <= end_date:
        week_type = get_week_type()
        counts[week_type] += 1
        festival = random.random() < 0.04
        for _ in range(7):
            if current > end_date:
                break
            count = apply_monthly_variation(get_daily_booking_count(week_type, current.weekday()), current)
            if festival:
                count = int(count * 0.50)
            days_since_event += 1
            if days_since_event >= random.randint(20, 30):
                count = int(count * 1.40)
                days_since_event = 0
            for _ in range(max(0, count)):
                hall_id, building, floor = get_hall()
                start_time, end_time = get_time_slot()
                dataset.append({
                    # uuid4 does not consume the seeded RNG, so daily counts stay reproducible per seed
                    "booking_id": str(uuid.uuid4()),
                    "hall_id": hall_id, "building": building, "floor": floor,
                    "date": current.strftime("%Y-%m-%d"), "start_time": start_time, "end_time": end_time,
                    "department": get_department(),
                })
            current += timedelta(days=1)
    return dataset, counts


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--end-date", help="last generated day, YYYY-MM-DD (default: today)")
    parser.add_argument("--days", type=int, default=365)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--output", default=OUTPUT_FILE)
    args = parser.parse_args(argv)
    random.seed(args.seed)
    end = datetime.strptime(args.end_date, "%Y-%m-%d").date() if args.end_date else None
    dataset, counts = generate_dataset(end, args.days)
    with open(args.output, mode="w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDNAMES)
        writer.writeheader()
        writer.writerows(dataset)
    print(f"SYNTHETIC data: {counts['HIGH']} high, {counts['NORMAL']} normal, {counts['LOW']} low weeks")
    print(f"Total synthetic bookings: {len(dataset)} -> {args.output}")


if __name__ == "__main__":
    main()
