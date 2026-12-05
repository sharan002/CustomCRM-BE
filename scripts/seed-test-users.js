// Creates/updates sample users (plain-text passwords) for local testing.   npm run seed:test
// Safe to re-run (upserts by username). DO NOT run against production.
const mongoose = require("mongoose");

const env = require("../config/env");
const { User } = require("../models");

const TEST_USERS = [
  { username: "testadmin", useremail: "testadmin@example.com", userNumber: "919000000001", role: "admin", password: "Admin@12345" },
  { username: "testuser",  useremail: "testuser@example.com",  userNumber: "919000000002", role: "user",  password: "User@12345" },
  { username: "testhr",    useremail: "testhr@example.com",    userNumber: "919000000003", role: "hr",    password: "Hr@123456" },
];

(async () => {
  if (/^mongodb\+srv:/i.test(env.mongoUri)) require("dns").setServers((process.env.DNS_SERVERS || "8.8.8.8,1.1.1.1").split(","));
  await mongoose.connect(env.mongoUri);
  const tenancy = require("../services/tenancy");
  await tenancy.init();
  await tenancy.runLegacy(async () => { // test users go into the main (legacy) workspace
  for (const u of TEST_USERS) {
    const { password, ...rest } = u;
    await User.findOneAndUpdate(
      { username: u.username },
      { ...rest, active: true, password },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    console.log(`✔ ${u.role.padEnd(5)} ${u.username} / ${password}`);
  }
  });
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
