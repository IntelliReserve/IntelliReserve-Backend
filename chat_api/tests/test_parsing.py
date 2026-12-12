from datetime import date

import pytest

from parsing import detect_intent, parse_date, parse_time, resolve_rooms

TODAY = date(2026, 12, 12)  # a Saturday
ROOMS = [
    {"name": "A-101", "block": "Academic Block 1", "type": "classroom"},
    {"name": "A-102", "block": "Academic Block 1", "type": "classroom"},
    {"name": "A-101-B2", "block": "Academic Block 2", "type": "classroom"},
    {"name": "D-204", "block": "Academic Block 1", "type": "classroom"},
]


@pytest.mark.parametrize("text,intent", [
    ("Hello", "greeting"), ("hi!", "greeting"), ("Good morning", "greeting"), ("hey there", "greeting"),
    ("Which hall is busy this week?", "demand"),  # contains "hi" inside words: must not be a greeting
    ("What is the predicted hall demand on December 15, 2026 at 10 AM?", "demand"),
    ("Is A-101 available tomorrow?", "availability"),
    ("Book A-101 for me tomorrow", "booking_action"),
    ("help", "help"), ("what can you do?", "help"), ("thanks", "thanks"),
    ("purple elephants", "unknown"),
])
def test_intents(text, intent):
    assert detect_intent(text) == intent


@pytest.mark.parametrize("text,expected", [
    ("demand on 2026-12-15", date(2026, 12, 15)),
    ("December 15, 2026 at 10 AM", date(2026, 12, 15)),
    ("15 December 2026", date(2026, 12, 15)),
    ("15th Dec 2026", date(2026, 12, 15)),
    ("Dec 15", date(2026, 12, 15)),
    ("on 1 March", date(2027, 3, 1)),          # no year, already passed this year -> next year
    ("10 December", date(2027, 12, 10)),       # 10 Dec 2026 is in the past -> next year
    ("tomorrow", date(2026, 12, 13)),
    ("day after tomorrow", date(2026, 12, 14)),
    ("today", TODAY),
    ("next monday", date(2026, 12, 14)),
    ("on saturday", TODAY),
    ("next saturday", date(2026, 12, 19)),
    ("15/12/2026", date(2026, 12, 15)),        # unambiguous: 15 cannot be a month
    ("5/5/2027", date(2027, 5, 5)),
    ("christmas day", date(2026, 12, 25)),
    ("christmas eve", date(2026, 12, 24)),
    ("new year's day", date(2027, 1, 1)),
    ("republic day 2027", date(2027, 1, 26)),
])
def test_dates(text, expected):
    assert parse_date(text, TODAY).value == expected


@pytest.mark.parametrize("text,error", [
    ("2026-02-30", "not a valid date"),
    ("31 February 2027", "not a valid date"),
    ("12/11/2026", "ambiguous"),
])
def test_invalid_or_ambiguous_dates(text, error):
    r = parse_date(text, TODAY)
    assert r.value is None and error in r.error


def test_no_date():
    assert parse_date("how busy is A-101", TODAY).value is None


@pytest.mark.parametrize("text,expected", [("at 10 AM", "10:00"), ("3:30 pm", "15:30"), ("12 am", "00:00"), ("14:00", "14:00"), ("noon", "12:00"), ("no time", None)])
def test_times(text, expected):
    assert parse_time(text) == expected


def test_room_resolution_variants():
    for text in ["demand for A-101", "a101 tomorrow", "Hall A 101?", "room a-101."]:
        r = resolve_rooms(text, ROOMS)
        assert [h["name"] for h in r.halls] == ["A-101"], text
        assert r.unknown_halls == []


def test_longest_name_wins():
    r = resolve_rooms("is A-101-B2 busy", ROOMS)
    assert [h["name"] for h in r.halls] == ["A-101-B2"]


def test_block_is_not_a_hall():
    r = resolve_rooms("Predict hall demand for Academic Block 1 on 2026-12-15 at 10:00 AM", ROOMS)
    assert r.halls == [] and r.block == "Academic Block 1" and r.unknown_halls == []
    r2 = resolve_rooms("demand in block 2 tomorrow", ROOMS)
    assert r2.block == "Academic Block 2"


def test_unknown_rooms_and_blocks_are_reported_not_invented():
    r = resolve_rooms("Hall A1 and Z-999 on 2026-12-15 at 10 AM", ROOMS)
    assert r.halls == [] and r.unknown_halls == ["A1", "Z-999"]
    assert resolve_rooms("Block A tomorrow", ROOMS).unknown_block == "Block A"


def test_dates_and_times_are_not_rooms():
    r = resolve_rooms("on Dec 15 2026 at 10 am or 14:00", ROOMS)
    assert r.unknown_halls == [] and r.halls == []


def test_moving_festivals_are_not_guessed():
    assert parse_date("busy during diwali?", TODAY).value is None
