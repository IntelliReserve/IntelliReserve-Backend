const v = require("../../src/utils/validation");

describe("input validation", () => {
  test("ObjectId must be a 24-hex string", () => {
    expect(v.isObjectId("0123456789abcdef01234567")).toBe(true);
    expect(v.isObjectId({ $ne: null })).toBe(false);
    expect(v.isObjectId("123")).toBe(false);
    expect(() => v.requireObjectId(["0123456789abcdef01234567"])).toThrow(/Invalid/);
  });
  test("strings are type-checked, trimmed and length-limited", () => {
    expect(v.str("  hi  ", { label: "x" })).toBe("hi");
    expect(() => v.str({ $gt: "" }, { label: "x" })).toThrow(/must be text/);
    expect(() => v.str("  ", { label: "x", required: true })).toThrow(/required/);
    expect(() => v.str("abc", { label: "x", max: 2 })).toThrow(/at most 2/);
  });
  test("email normalisation", () => {
    expect(v.email(" A@B.Co ")).toBe("a@b.co");
    expect(() => v.email("nope")).toThrow();
  });
  test("passwords: 12+ chars, max 72 bytes", () => {
    expect(() => v.newPassword("short")).toThrow();
    expect(() => v.newPassword("é".repeat(40))).toThrow();
    expect(v.newPassword("a-long-enough-password")).toBe("a-long-enough-password");
  });
  test("optional integers", () => {
    expect(v.optionalInt("30", { label: "n", min: 1, max: 100 })).toBe(30);
    expect(v.optionalInt(undefined, { label: "n", min: 1, max: 100 })).toBeNull();
    expect(() => v.optionalInt("3.5", { label: "n", min: 1, max: 100 })).toThrow();
    expect(() => v.optionalInt(0, { label: "n", min: 1, max: 100 })).toThrow();
  });
});
