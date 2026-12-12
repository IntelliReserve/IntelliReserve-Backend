/** Drops the browser-test database (only if its name ends with _test). Used by Playwright's global teardown. */
const mongoose = require("mongoose");

const uri = process.env.MONGO_E2E_URI || "mongodb://127.0.0.1:27017/intellireserve_e2e_test?replicaSet=rs0&directConnection=true";

(async () => {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  const name = mongoose.connection.name;
  if (!name.endsWith("_test")) throw new Error(`Refusing to drop "${name}"`);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  console.log(`Dropped ${name}`);
})().catch(err => {
  console.error(err.message);
  process.exit(1);
});
