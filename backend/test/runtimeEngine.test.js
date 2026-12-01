const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("backend Docker image and package engine meet Google Auth library minimum", () => {
  const root = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  const frontendDockerfile = fs.readFileSync(path.join(root, "..", "frontend", "Dockerfile"), "utf8");
  const authEngine = lock.packages["node_modules/google-auth-library"].engines.node;
  const minimum = Number(authEngine.match(/>=\s*(\d+)/)?.[1]);
  const declared = Number(pkg.engines.node.match(/>=\s*(\d+)/)?.[1]);
  const image = Number(dockerfile.match(/^FROM node:(\d+)/m)?.[1]);
  assert.ok(minimum > 0 && declared >= minimum && image >= minimum, "Docker and package engine constraints must satisfy the locked Google Auth runtime requirement");
  assert.match(dockerfile, /HEALTHCHECK[^\n]+\/health/);
  assert.match(frontendDockerfile, /HEALTHCHECK[^\n]+:5173\//);
  assert.match(dockerfile, /^FROM node:22-bookworm$/m, "backend image must run Node 22 on Debian 12 Bookworm");
  assert.match(frontendDockerfile, /^FROM node:22-bookworm$/m, "frontend image must run Node 22 on Debian 12 Bookworm");
});
