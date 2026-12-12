"""Deterministic understanding of chat messages (no LLM).

Everything here is pure and unit-tested: intent detection, date and time
parsing in the campus timezone, and resolution of room / block names against
the rooms that actually exist (sent by the API with each message).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, timedelta

MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"], 1)}
MONTHS.update({k[:3]: v for k, v in list(MONTHS.items())})
MONTHS["sept"] = 9
WEEKDAYS = {d: i for i, d in enumerate(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])}
WEEKDAYS.update({k[:3]: v for k, v in list(WEEKDAYS.items())})
MONTH_RE = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
WEEKDAY_RE = r"(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)"
MAX_DAYS = 366
# Only holidays with a FIXED calendar date. Lunar/regional festivals (Diwali, Eid, Holi …)
# move every year and are deliberately not guessed.
FIXED_HOLIDAYS = {
    r"\bchristmas eve\b": (12, 24),
    r"\b(christmas|xmas)( day)?\b": (12, 25),
    r"\bnew year'?s eve\b": (12, 31),
    r"\bnew year'?s?( day)?\b": (1, 1),
    r"\brepublic day\b": (1, 26),
    r"\bindependence day\b": (8, 15),
    r"\bgandhi jayanti\b": (10, 2),
}

GREETING_RE = re.compile(r"^\s*(hi+|hello+|hey+|hiya|namaste|good\s+(morning|afternoon|evening)|greetings)\b[\s!.,]*(there|assistant|bot)?[\s!.,]*$", re.I)
THANKS_RE = re.compile(r"^\s*(thanks|thank\s+you|thx|ok(ay)?|great|cool)\b[\s!.,]*$", re.I)
HELP_RE = re.compile(r"\b(help|what can you do|how (do|can) i use|what do you (know|do)|commands|examples?)\b", re.I)
BOOK_RE = re.compile(r"\b(book|reserve|make a (booking|reservation)|cancel|approve)\b", re.I)
AVAIL_RE = re.compile(r"\b(available|availability|free|vacant|empty|occupied|already booked|is .{1,30} booked)\b", re.I)
DEMAND_RE = re.compile(r"\b(demand|busy|busiest|crowded|predict(ed|ion)?|forecast|how many (bookings|requests)|rush|peak)\b", re.I)
DATEISH_RE = re.compile(r"\d|\b(week|weekend|month|christmas|diwali|holiday|eve|fortnight|tonight|day after)\b", re.I)


@dataclass
class DateResult:
    value: date | None = None
    raw: str | None = None
    error: str | None = None


@dataclass
class Rooms:
    halls: list[dict] = field(default_factory=list)        # resolved rooms
    unknown_halls: list[str] = field(default_factory=list) # room-like tokens that do not exist
    block: str | None = None                               # resolved block name
    unknown_block: str | None = None


def detect_intent(text: str) -> str:
    if GREETING_RE.match(text):
        return "greeting"
    if THANKS_RE.match(text):
        return "thanks"
    if BOOK_RE.search(text):
        return "booking_action"
    if AVAIL_RE.search(text):
        return "availability"
    if DEMAND_RE.search(text):
        return "demand"
    if HELP_RE.search(text):
        return "help"
    return "unknown"


def _valid(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _with_year(m: int, d: int, year: str | None, today: date) -> date | None:
    if year:
        return _valid(int(year), m, d)
    candidate = _valid(today.year, m, d)
    if candidate and candidate < today:  # "15 December" without a year means the next one
        candidate = _valid(today.year + 1, m, d)
    return candidate


def parse_date(text: str, today: date) -> DateResult:
    t = text.lower()

    m = re.search(r"\bday after tomorrow\b", t)
    if m:
        return DateResult(today + timedelta(days=2), m.group(0))
    for word, delta in (("today", 0), ("tonight", 0), ("tomorrow", 1), ("tmrw", 1), ("yesterday", -1)):
        m = re.search(rf"\b{word}\b", t)
        if m:
            return DateResult(today + timedelta(days=delta), m.group(0))

    for pattern, (mon, dd) in FIXED_HOLIDAYS.items():
        m = re.search(pattern, t)
        if m:
            year = re.search(r"\b(20\d{2})\b", t)
            return DateResult(_with_year(mon, dd, year.group(1) if year else None, today), m.group(0))

    m = re.search(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b", t)
    if m:
        d = _valid(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        return DateResult(d, m.group(0), None if d else f"{m.group(0)} is not a valid date")

    # 15 December 2026 / 15th Dec / 15 dec, 2026
    m = re.search(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?{MONTH_RE}\b,?\s*(\d{{4}})?", t)
    if m:
        mon = MONTHS[m.group(2)[:3] if m.group(2)[:4] != "sept" else "sept"]
        d = _with_year(mon, int(m.group(1)), m.group(3), today)
        return DateResult(d, m.group(0).strip(), None if d else f"\"{m.group(0).strip()}\" is not a valid date")
    # December 15, 2026 / Dec 15th
    m = re.search(rf"\b{MONTH_RE}\s+(\d{{1,2}})(?:st|nd|rd|th)?\b,?\s*(\d{{4}})?", t)
    if m:
        mon = MONTHS[m.group(1)[:3] if m.group(1)[:4] != "sept" else "sept"]
        d = _with_year(mon, int(m.group(2)), m.group(3), today)
        return DateResult(d, m.group(0).strip(), None if d else f"\"{m.group(0).strip()}\" is not a valid date")

    # 15/12/2026 or 15-12-2026 (day first). Both parts <= 12 and different -> ambiguous.
    m = re.search(r"\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b", t)
    if m:
        a, b, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if a <= 12 and b <= 12 and a != b:
            return DateResult(None, m.group(0), f"\"{m.group(0)}\" is ambiguous (day/month order). Please use YYYY-MM-DD, e.g. {y}-{b:02d}-{a:02d}.")
        d = _valid(y, b, a) if a > 12 or a == b else _valid(y, a, b)
        return DateResult(d, m.group(0), None if d else f"\"{m.group(0)}\" is not a valid date")

    m = re.search(rf"\b(next|this|on|coming)?\s*{WEEKDAY_RE}\b", t)
    if m:
        target = WEEKDAYS[m.group(2)[:3]]
        ahead = (target - today.weekday()) % 7
        if m.group(1) == "next" and ahead == 0:
            ahead = 7
        return DateResult(today + timedelta(days=ahead), m.group(0).strip())
    return DateResult()


def parse_time(text: str) -> str | None:
    """Best-effort HH:MM from '10 am', '10:30 pm', '14:00'. Informational only (the model is daily)."""
    t = text.lower()
    m = re.search(r"\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?=\W|$)", t)
    if m:
        h, mi = int(m.group(1)), int(m.group(2) or 0)
        if not 1 <= h <= 12 or mi > 59:
            return None
        pm = m.group(3).startswith("p")
        h = (h % 12) + (12 if pm else 0)
        return f"{h:02d}:{mi:02d}"
    m = re.search(r"\b([01]?\d|2[0-3]):([0-5]\d)\b", t)
    if m:
        return f"{int(m.group(1)):02d}:{m.group(2)}"
    if re.search(r"\bnoon\b", t):
        return "12:00"
    return None


def _name_pattern(name: str) -> re.Pattern:
    # "A-101" matches A-101, A101, A 101 (case-insensitive) as a whole token.
    parts = [re.escape(p) for p in re.split(r"[-\s]+", name.strip()) if p]
    return re.compile(r"(?<![a-z0-9])" + r"[-\s]?".join(parts) + r"(?![a-z0-9])", re.I)


# A room-like token is letters+digits written together ("A1", "Z-999"), or after the word
# hall/room it may contain a space ("Hall A 1"). "on 12" (from "on 12/11/2026") is not one.
ROOMLIKE_RE = re.compile(
    r"(?<![a-z0-9])(?:(?:hall|room|classroom)\s+([a-z]{1,3}\s?-?\s?\d{1,4}(?:-b\d+)?)|([a-z]{1,3}-?\d{1,4}(?:-b\d+)?))(?![a-z0-9])", re.I)
BLOCK_STOPWORDS = {"in", "the", "which", "this", "that", "any", "each", "every", "same", "other", "for", "of", "at", "on", "a", "my", "your", "whole", "entire"}


def resolve_rooms(text: str, resources: list[dict]) -> Rooms:
    result = Rooms()
    remaining = text
    # Longest names first so "A-101-B2" wins over "A-101".
    for res in sorted(resources, key=lambda r: len(r.get("name", "")), reverse=True):
        name = res.get("name") or ""
        if not name:
            continue
        pattern = _name_pattern(name)
        if pattern.search(remaining):
            result.halls.append(res)
            remaining = pattern.sub(" ", remaining)

    blocks = sorted({r.get("block") for r in resources if r.get("block")}, key=len, reverse=True)
    for block in blocks:
        if re.search(re.escape(block), remaining, re.I):
            result.block = block
            remaining = re.sub(re.escape(block), " ", remaining, flags=re.I)
            break
    if not result.block:
        # "block 2" is preferred over "<word> block"; words like "in"/"the" are not block names.
        m = re.search(r"\bblock\s+([a-z0-9]+)\b", remaining, re.I)
        if not m:
            m = next((c for c in re.finditer(r"\b([a-z0-9]+)\s+block\b", remaining, re.I)
                      if c.group(1).lower() not in BLOCK_STOPWORDS
                      and (len(c.group(1)) > 1 or c.group(1).isupper() or c.group(1).isdigit())), None)
        if m:
            token = m.group(1).lower()
            matches = [b for b in blocks if re.search(rf"(?<![a-z0-9]){re.escape(token)}(?![a-z0-9])", b, re.I)]
            if len(matches) == 1:
                result.block = matches[0]
            else:
                result.unknown_block = m.group(0).strip()
            remaining = remaining.replace(m.group(0), " ")

    # Room-like tokens that matched nothing (e.g. "Hall A1", "Z-999"), excluding dates/times.
    stripped = re.sub(r"\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}[/.-]\d{1,2}[/.-]\d{4}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm)\b",
                      " ", remaining, flags=re.I)
    for m in ROOMLIKE_RE.finditer(stripped):
        token = (m.group(1) or m.group(2)).strip()
        if re.fullmatch(r"(?i)(am|pm|st|nd|rd|th)\s?-?\s?\d+", token) or token.lower().startswith(tuple(MONTHS)):
            continue
        if re.search(r"[a-z]", token, re.I) and re.search(r"\d", token):
            result.unknown_halls.append(token.upper().replace(" ", ""))
    return result


def looks_like_date_phrase(text: str) -> bool:
    return bool(DATEISH_RE.search(text))
