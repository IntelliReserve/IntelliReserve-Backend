const { parseInterval, parseLocalDateTime, monthWindow, parseMonth, overlaps } = require("../../src/utils/time");

describe("campus time parsing (TZ=Asia/Kolkata)", () => {
  test("parses local campus time", () => {
    const d = parseLocalDateTime("2026-12-15", "10:00");
    expect(d.toISOString()).toBe("2026-12-15T04:30:00.000Z");
  });
  test.each([["2026-02-30", "10:00"], ["2026-13-01", "10:00"], ["2026-12-15", "24:00"], ["15-12-2026", "10:00"], ["2026-12-15", "10am"], [null, "10:00"], [{}, "10:00"]])(
    "rejects %p %p", (date, time) => expect(() => parseLocalDateTime(date, time)).toThrow());
  test("end must be after start", () => {
    expect(() => parseInterval("2026-12-15", "12:00", "12:00")).toThrow(/End time/);
    expect(parseInterval("2026-12-15", "10:00", "12:00").end - parseInterval("2026-12-15", "10:00", "12:00").start).toBe(7200000);
  });
  test("month window is the campus calendar month", () => {
    const w = monthWindow(new Date("2026-12-31T20:00:00Z")); // 1 Jan 2027 01:30 IST
    expect(w.start.toISOString()).toBe("2026-12-31T18:30:00.000Z"); // 1 Jan 2027 00:00 IST
    expect(parseMonth("2026-12").start.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(() => parseMonth("2026-00")).toThrow();
    expect(parseMonth(undefined)).toBeNull();
  });
  test("half-open overlap", () => {
    const iv = (s, e) => ({ start: s, end: e });
    expect(overlaps(iv(10, 12), iv(11, 13))).toBe(true);
    expect(overlaps(iv(10, 12), iv(12, 13))).toBe(false);
    expect(overlaps(iv(10, 12), iv(8, 10))).toBe(false);
    expect(overlaps(iv(10, 12), iv(9, 13))).toBe(true);
  });
});
