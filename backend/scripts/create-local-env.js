const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const backend = process.cwd();
const target = path.join(backend, ".env");
if (fs.existsSync(target)) {
  console.log("exists");
  process.exit(0);
}
const p = (...segments) => path.join(backend, ...segments).replace(/\\/g, "/");
const lines = [
  "NODE_ENV=development",
  "PORT=5055",
  `DB_FILE=${p("data", "m13-demo", "farmer-store-demo.sqlite")}`,
  `UPLOAD_DIR=${p("data", "m13-demo", "uploads")}`,
  "FRONTEND_BASE_URL=http://127.0.0.1:5174",
  `JWT_SECRET=${crypto.randomBytes(48).toString("hex")}`,
  `DELIVERY_LOCATION_ENCRYPTION_KEY=${crypto.randomBytes(32).toString("hex")}`,
  "EMAIL_PROVIDER=dev",
  "EMAIL_FROM=Farmer Store <no-reply@demo.farmer-store.test>",
];
fs.writeFileSync(target, `${lines.join("\n")}\n`, { mode: 0o600 });
console.log("created local ignored .env");
