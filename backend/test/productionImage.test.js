const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backendRoot = path.join(__dirname, "..");
const dockerfile = fs.readFileSync(path.join(backendRoot, "Dockerfile.production"), "utf8");
const packageJson = JSON.parse(fs.readFileSync(path.join(backendRoot, "package.json"), "utf8"));
const readme = fs.readFileSync(path.join(backendRoot, "..", "README.md"), "utf8");

const SUPPORTED_EXTENSIONS = [".js", ".json", ".node"];
const JAVASCRIPT_EXTENSIONS = new Set([".js", ".cjs"]);

function stripComments(source) {
  let output = "";
  let index = 0;
  let quote = null;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      output += char;
      if (char === "\\") {
        output += source[index + 1] || "";
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      output += char;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function resolveLocalModule(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (SUPPORTED_EXTENSIONS.includes(path.extname(base)) || path.extname(base) === ".cjs") candidates.push(base);
  for (const extension of SUPPORTED_EXTENSIONS) candidates.push(`${base}${extension}`);
  for (const extension of SUPPORTED_EXTENSIONS) candidates.push(path.join(base, `index${extension}`));
  const packageJsonPath = path.join(base, "package.json");
  if (fs.existsSync(packageJsonPath) && fs.statSync(packageJsonPath).isFile()) {
    const main = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")).main;
    if (main) {
      const mainBase = path.resolve(base, main);
      candidates.push(mainBase);
      for (const extension of SUPPORTED_EXTENSIONS) candidates.push(`${mainBase}${extension}`);
      for (const extension of SUPPORTED_EXTENSIONS) candidates.push(path.join(mainBase, `index${extension}`));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`Unable to resolve local require "${specifier}" from ${path.relative(backendRoot, fromFile)}`);
}

function collectLocalRequireClosure(entryFile, rootDirectory = backendRoot) {
  const pending = [path.resolve(entryFile)];
  const visited = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    if (!JAVASCRIPT_EXTENSIONS.has(path.extname(file))) continue;
    const source = stripComments(fs.readFileSync(file, "utf8"));
    const requirePattern = /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
    let match;
    while ((match = requirePattern.exec(source))) {
      const specifier = match[2];
      if (!specifier.startsWith(".") && !specifier.startsWith("/")) continue;
      const resolved = resolveLocalModule(file, specifier);
      const relative = path.relative(rootDirectory, resolved).split(path.sep).join("/");
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`Local require escapes backend root: ${specifier} from ${path.relative(rootDirectory, file)}`);
      }
      pending.push(resolved);
    }
  }
  return new Set(
    [...visited]
      .map((file) => path.relative(rootDirectory, file).split(path.sep).join("/"))
      .filter((file) => !file.startsWith(".."))
      .sort()
  );
}

function listFilesRecursive(directory, base = directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(fullPath, base));
    else if (entry.isFile()) files.push(path.relative(base, fullPath).split(path.sep).join("/"));
  }
  return files;
}

function parseDockerfileCopies(contents) {
  const joined = contents.replace(/\\\r?\n/g, " ");
  const allowed = new Set();
  const copyInstructions = [];
  for (const rawLine of joined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^COPY\s+--chown=node:node\s+/.test(line)) continue;
    const tokens = line.split(/\s+/);
    const destination = tokens.pop();
    const sources = tokens.slice(2);
    const destDir = destination.replace(/^\.\//, "").replace(/\/$/, "");
    copyInstructions.push({ raw: line, sources, destination });
    for (const source of sources) {
      const sourcePath = path.resolve(backendRoot, source);
      if (!fs.existsSync(sourcePath)) throw new Error(`Dockerfile COPY source does not exist: ${source}`);
      const stat = fs.statSync(sourcePath);
      if (stat.isDirectory()) {
        for (const relativeFile of listFilesRecursive(sourcePath)) {
          allowed.add(path.posix.join(destDir, relativeFile));
        }
      } else {
        allowed.add(path.posix.join(destDir, path.basename(source)));
      }
    }
  }
  return { allowed, copyInstructions };
}

test("production runtime COPY allowlist covers the complete local require closure", () => {
  const closure = collectLocalRequireClosure(path.join(backendRoot, "index.js"));
  const { allowed, copyInstructions } = parseDockerfileCopies(dockerfile);
  const missing = [...closure].filter((file) => !allowed.has(file));
  assert.deepEqual(missing, [], `Production Dockerfile is missing reachable runtime modules: ${missing.join(", ")}`);
  assert.ok(copyInstructions.length >= 2, "production runtime must use explicit COPY instructions for application modules");
  for (const required of ["databaseHandle.js", "postgres.js", "storageAdapter.js", "repositories/notificationRepository.js"]) {
    assert.ok(closure.has(required), `${required} should be part of the scanned runtime closure`);
    assert.ok(allowed.has(required), `${required} must be copied into the production runtime image`);
  }
});

test("production COPY allowlist excludes tests, databases, secrets, evidence and maintenance utilities", () => {
  const { allowed, copyInstructions } = parseDockerfileCopies(dockerfile);
  const copiedSources = copyInstructions.flatMap((instruction) => instruction.sources);
  const forbiddenSourcePattern = /(^|\/)(test|tests|audit|data|backup|backups)(\/|$)|\.test\.[cm]?js$|\.sqlite3?$|\.db$|(^|\/)\.env|package-lock\.json$|db\.sqlite$|backup-diagnostic\.cjs$|m13-image-manifest\.json$/;
  for (const source of copiedSources) {
    assert.doesNotMatch(source, forbiddenSourcePattern, `runtime image must not copy ${source}`);
  }
  for (const file of allowed) {
    assert.doesNotMatch(file, /(^|\/)(test|tests|data|backups)(\/|$)|\.test\.[cm]?js$|\.sqlite3?$|(^|\/)\.env/, `runtime image must not contain ${file}`);
  }
  for (const file of ["seed.js", "seed_products.js", "add_and_update_images.js", "create_users.js", "replace_images.js"]) {
    assert.equal(allowed.has(file), false, `${file} must stay out of the production runtime`);
    assert.ok(!copyInstructions.some((instruction) => instruction.sources.includes(file)));
  }
  assert.match(dockerfile, /COPY --from=build[^\n]*node_modules/);
  assert.match(dockerfile, /COPY vendor \.\/vendor/);
  assert.match(dockerfile, /COPY --chown=node:node vendor \.\/vendor/);
  assert.ok(copyInstructions.some(({ sources, destination }) =>
    destination === "./repositories/" && sources.includes("repositories/notificationRepository.js")
  ), "repository modules must be copied explicitly");
  assert.ok(!copiedSources.includes("repositories"), "copy repository files individually");
  assert.match(dockerfile, /ENV NODE_ENV=production/);
  assert.ok(Object.values(packageJson.scripts || {}).every((script) => !script.includes("replace_images.js")), "the unsupported utility must not be advertised as a package command");
  assert.match(readme, /replace_images\.js` is retained as an unsupported legacy utility/i);
});

test("require closure follows directory indexes, JSON and native modules, and ignores comments", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "fs-production-closure-"));
  try {
    fs.mkdirSync(path.join(fixture, "lib"), { recursive: true });
    fs.writeFileSync(path.join(fixture, "index.js"), [
      "// require('./commented-out')",
      "/* require('./also-commented') */",
      "const lib = require('./lib');",
      "const data = require('./data.json');",
      "const native = require('./feature.node');",
      "const direct = require('./direct.js');",
      "const common = require('./common.cjs');",
      "module.exports = { lib, data, native, direct };",
    ].join("\n"));
    fs.writeFileSync(path.join(fixture, "lib", "index.js"), "module.exports = require('../nested');\n");
    fs.writeFileSync(path.join(fixture, "nested.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(fixture, "data.json"), "{}\n");
    fs.writeFileSync(path.join(fixture, "feature.node"), "");
    fs.writeFileSync(path.join(fixture, "direct.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(fixture, "common.cjs"), "module.exports = require('./nested');\n");
    const closure = collectLocalRequireClosure(path.join(fixture, "index.js"), fixture);
    assert.deepEqual([...closure].sort(), ["common.cjs", "data.json", "direct.js", "feature.node", "index.js", "lib/index.js", "nested.js"].sort());
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("require closure fails loudly on unresolved local modules", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "fs-production-missing-"));
  try {
    fs.writeFileSync(path.join(fixture, "index.js"), "require('./does-not-exist');\n");
    assert.throws(
      () => collectLocalRequireClosure(path.join(fixture, "index.js"), fixture),
      /Unable to resolve local require/
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("copy allowlist comparison detects an uncovered runtime module", () => {
  const { allowed } = parseDockerfileCopies(dockerfile);
  const closure = collectLocalRequireClosure(path.join(backendRoot, "index.js"));
  const simulatedMissingCopy = new Set(allowed);
  simulatedMissingCopy.delete("databaseHandle.js");
  const missing = [...closure].filter((file) => !simulatedMissingCopy.has(file));
  assert.deepEqual(missing, ["databaseHandle.js"]);
});
