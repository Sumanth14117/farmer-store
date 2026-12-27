"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..", "..");
const backendRoot = path.join(repoRoot, "backend");
const dockerfilePath = path.join(backendRoot, "Dockerfile.production");
const m13ManifestPath = path.join(backendRoot, "catalogue", "m13-image-manifest.json");
const m13ProductsPath = path.join(backendRoot, "catalogue", "m13-products.json");
const m14ManifestPath = path.join(backendRoot, "catalogue", "m14-image-manifest.json");

const PROTECTED_M13_HASH = "67d4792414ffa2d3fabd61317240f288b63d8e471bb1d7c6523edf45657cf4a0";

function dockerAvailable() {
  const result = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10000 });
  return result.status === 0;
}

const dockerSkipReason = dockerAvailable() ? false : "Docker daemon is not available";

test("protected M13 manifest remains unchanged and complete", () => {
  const hash = crypto.createHash("sha256").update(fs.readFileSync(m13ManifestPath)).digest("hex");
  assert.equal(hash, PROTECTED_M13_HASH);

  const manifest = JSON.parse(fs.readFileSync(m13ManifestPath, "utf8"));
  const products = JSON.parse(fs.readFileSync(m13ProductsPath, "utf8"));
  assert.equal(products.length, 80);
  assert.equal(manifest.items.length, 80);
  assert.equal(new Set(manifest.items.map((item) => item.productKey)).size, 80);
  assert.equal(manifest.items.every((item) => item.downloadStatus === "downloaded-and-verified"), true);
  assert.equal(manifest.items.every((item) => typeof item.sha256 === "string" && /^[0-9a-fA-F]{64}$/.test(item.sha256)), true);
  assert.equal(Object.prototype.hasOwnProperty.call(manifest, "missingImages"), false);
});

test("M14 manifest validation remains strict", () => {
  const manifest = JSON.parse(fs.readFileSync(m14ManifestPath, "utf8"));
  assert.equal(manifest.items.length, 120);
  assert.deepEqual(manifest.missingImages, []);
});

test("Docker production build validates and ships M13 and M14 catalogue assets", {
  timeout: 300000,
  skip: dockerSkipReason || undefined,
}, (t) => {
  const imageTag = `farmer-store-m13-docker-test-${crypto.randomUUID()}`;
  t.after(() => {
    spawnSync("docker", ["rmi", "-f", imageTag], { stdio: "ignore", timeout: 60000 });
  });

  const build = spawnSync(
    "docker",
    ["build", "-f", "backend/Dockerfile.production", "-t", imageTag, "backend"],
    { cwd: repoRoot, encoding: "utf8", timeout: 300000, maxBuffer: 20 * 1024 * 1024 },
  );
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const verificationCommand =
    'test -f /app/catalogue/m13-image-manifest.json && ' +
    'test "$(find /app/catalogue/m13/images -maxdepth 1 -type f | wc -l)" -eq 80 && ' +
    'test -f /app/catalogue/m14-image-manifest.json && ' +
    'test "$(find /app/catalogue/m14/images -maxdepth 1 -type f | wc -l)" -eq 120';

  const runtimeCheck = spawnSync(
    "docker",
    ["run", "--rm", imageTag, "sh", "-c", verificationCommand],
    { encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  assert.equal(runtimeCheck.status, 0, runtimeCheck.stderr || runtimeCheck.stdout);
});