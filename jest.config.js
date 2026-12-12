module.exports = {
  testEnvironment: "node",
  testMatch: ["**/__tests__/**/*.test.js"],
  setupFiles: ["<rootDir>/__tests__/helpers/env.js"],
  transform: {},
  verbose: true,
  testTimeout: 60000
};
