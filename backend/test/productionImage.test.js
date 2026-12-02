const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dockerfile = fs.readFileSync(path.join(__dirname, "..", "Dockerfile.production"), "utf8");
const copyBlock = dockerfile.match(/COPY --chown=node:node index\.js[\s\S]*?\.\//)?.[0];
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const readme = fs.readFileSync(path.join(__dirname, "..", "..", "README.md"), "utf8");

test("production runtime COPY allowlist contains application modules and excludes maintenance scripts", () => {
  assert.ok(copyBlock, "production runtime must use an explicit application-module COPY allowlist");
  for (const file of ["index.js", "config.js", "db.js", "sqlite.js", "middleware.js", "authRoutes.js", "authSessions.js", "adminRoutes.js", "adminProductRoutes.js", "farmerApplicationRoutes.js", "marketplaceRoutes.js", "productSearch.js", "orderRoutes.js", "productRoutes.js", "productVisibility.js", "imageRights.js", "profileRoutes.js", "reviewRoutes.js", "productImageStorage.js", "uploadLimits.js", "publicProductCard.js", "customerExperienceRoutes.js"]) {
    assert.match(copyBlock, new RegExp(`\\b${file.replaceAll(".", "\\.")}\\b`), `${file} must be shipped`);
  }
  for (const file of ["seed.js", "seed_products.js", "add_and_update_images.js", "create_users.js", "replace_images.js"]) {
    assert.doesNotMatch(copyBlock, new RegExp(`\\b${file.replaceAll(".", "\\.")}\\b`), `${file} must stay out of the production runtime`);
  }
  assert.match(dockerfile, /COPY --from=build[^\n]*node_modules/);
  assert.match(dockerfile, /COPY vendor \.\/vendor/);
  assert.match(dockerfile, /COPY --chown=node:node vendor \.\/vendor/);
  assert.match(dockerfile, /ENV NODE_ENV=production/);
  assert.ok(Object.values(packageJson.scripts || {}).every(script => !script.includes("replace_images.js")), "the unsupported utility must not be advertised as a package command");
  assert.match(readme, /replace_images\.js` is retained as an unsupported legacy utility/i);
});
