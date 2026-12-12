const { computePenalty } = require("../../src/services/occupancy");

describe("computePenalty (original rule: 10 + 5 per full 5 credits over quota)", () => {
  test.each([
    // usedBefore, cost, quota, expected penalty
    [0, 1, 20, 0],    // 1/20
    [19, 1, 20, 0],   // exactly at quota
    [20, 1, 20, 10],  // excess 1
    [23, 1, 20, 10],  // excess 4
    [24, 1, 20, 15],  // excess 5
  ])("used %i + cost %i vs quota %i → penalty %i", (used, cost, quota, penalty) => {
    expect(computePenalty(used, cost, quota).penalty).toBe(penalty);
  });
  test("larger excess", () => {
    expect(computePenalty(29, 1, 20)).toEqual({ total: 30, excess: 10, penalty: 20 });
    expect(computePenalty(0, 3, 2)).toEqual({ total: 3, excess: 1, penalty: 10 });
  });
});
