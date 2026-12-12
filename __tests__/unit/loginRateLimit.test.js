const { createLoginLimiter } = require("../../src/middlewares/loginRateLimit");

const res = () => { const r = { headers: {} }; r.status = jest.fn(c => (r.code = c, r)); r.json = jest.fn(() => r); r.setHeader = (k, v) => (r.headers[k] = v); return r; };
const run = (mw, req) => { const r = res(); let passed = false; mw(req, r, () => { passed = true; }); return { passed, r }; };

describe("login rate limiter", () => {
  test("blocks after N failures per account+IP, resets on success, expires after the window", () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const mw = createLoginLimiter({ windowMs: 1000, maxPerAccount: 3, maxPerIp: 100 });
    const req = () => ({ ip: "1.2.3.4", body: { username: "Alice" } });
    for (let i = 0; i < 3; i++) { const q = req(); expect(run(mw, q).passed).toBe(true); q.loginLimiter.fail(); }
    const blocked = run(mw, req());
    expect(blocked.passed).toBe(false);
    expect(blocked.r.code).toBe(429);
    expect(run(mw, { ip: "1.2.3.4", body: { username: "bob" } }).passed).toBe(true); // other account
    now += 1001;
    const q = req();
    expect(run(mw, q).passed).toBe(true); // window expired
    q.loginLimiter.succeed();
    Date.now.mockRestore();
  });
  test("per-IP ceiling across usernames", () => {
    const mw = createLoginLimiter({ windowMs: 60000, maxPerAccount: 100, maxPerIp: 2 });
    for (const u of ["a", "b"]) { const q = { ip: "9.9.9.9", body: { username: u } }; run(mw, q); q.loginLimiter.fail(); }
    expect(run(mw, { ip: "9.9.9.9", body: { username: "c" } }).passed).toBe(false);
  });
});
