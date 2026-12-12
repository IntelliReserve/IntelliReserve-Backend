/**
 * Backend for the browser end-to-end tests (frontend/e2e). Starts the REAL app on
 * 127.0.0.1:8100 against a fresh, DEDICATED database (intellireserve_e2e_test),
 * seeded with an admin, two coordinators and rooms A-101..A-104.
 * The database is dropped again when the process is stopped.
 *
 *   node tests/e2e/server.js        (Playwright starts this automatically)
 */
process.env.MONGO_TEST_URI = process.env.MONGO_E2E_URI || "mongodb://127.0.0.1:27017/intellireserve_e2e_test?replicaSet=rs0&directConnection=true";
const h = require("../helpers/testApp");

const PORT = Number(process.env.E2E_API_PORT || 8100);
const WEB_PORT = Number(process.env.E2E_WEB_PORT || 5180);

async function main() {
  const app = await h.setup({ origins: [`http://localhost:${WEB_PORT}`, `http://127.0.0.1:${WEB_PORT}`] });
  await h.createUser("e2e_admin", "admin");
  await h.createUser("coordinator1");
  await h.createUser("coordinator2");
  for (const name of ["A-101", "A-102", "A-103", "A-104"]) await h.createRoom(name);
  const server = app.listen(PORT, "127.0.0.1", () => console.log(`E2E API ready on http://127.0.0.1:${PORT} (password: ${h.PASSWORD})`));
  const stop = async () => {
    server.close();
    await h.teardown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
