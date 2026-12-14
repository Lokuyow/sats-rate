const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const outputPath = path.join(projectRoot, "assets", "generated", "sw-manifest.js");
const shouldCheck = process.argv.includes("--check");
const packageJsonPath = path.join(projectRoot, "package.json");
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));

const includeFiles = ["index.html", "main.js", "manifest.json", path.join("currencies", "index.html"), path.join("what-are-zaps", "index.html")];
const includeDirectories = ["assets", "lib"];
const includeExtensions = new Set([
  ".css",
  ".html",
  ".ico",
  ".js",
  ".json",
  ".png",
  ".svg",
  ".webp",
  ".woff2",
]);
const excludedRelativePaths = new Set(["assets/generated/sw-manifest.js"]);
const excludedPathPrefixes = [];

function shouldIncludeRelativePath(relativePath) {
  return !excludedRelativePaths.has(relativePath);
}

function toWebPath(absolutePath) {
  const relativePath = path.relative(projectRoot, absolutePath).replace(/\\/g, "/");
  return `/${relativePath}`;
}

function collectFiles(directoryPath) {
  const entries = fs.readdirSync(directoryPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const absolutePath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(absolutePath));
      continue;
    }

    const relativePath = path.relative(projectRoot, absolutePath).replace(/\\/g, "/");
    if (!includeExtensions.has(path.extname(entry.name)) || !shouldIncludeRelativePath(relativePath)) {
      continue;
    }

    files.push(absolutePath);
  }

  return files;
}

function buildAssetList() {
  const files = new Set();

  for (const relativePath of includeFiles) {
    const absolutePath = path.join(projectRoot, relativePath);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`Missing required file: ${relativePath}`);
    }

    if (!shouldIncludeRelativePath(relativePath.replace(/\\/g, "/"))) {
      continue;
    }

    files.add(absolutePath);
  }

  for (const directory of includeDirectories) {
    const absoluteDirectory = path.join(projectRoot, directory);
    if (!fs.existsSync(absoluteDirectory)) {
      continue;
    }

    for (const absolutePath of collectFiles(absoluteDirectory)) {
      files.add(absolutePath);
    }
  }

  return Array.from(files)
    .map((absolutePath) => toWebPath(absolutePath))
    .sort((left, right) => left.localeCompare(right));
}

function getReleaseVersion() {
  if (typeof packageJson.version !== "string" || packageJson.version.trim() === "") {
    throw new Error("package.json must define a non-empty version for the service worker release.");
  }

  return packageJson.version.trim();
}

// git の core.autocrlf=true（Windows）では作業ツリーのテキストファイルが CRLF になるため、
// 改行を LF に揃えてからハッシュする。こうしないと OS によって revision が変わり、
// Windows では sw:check が常に失敗し、release で不要な revision 変更がコミットされる。
const textExtensions = new Set([".css", ".html", ".js", ".json", ".svg"]);

function readAssetForRevision(assetPath) {
  const content = fs.readFileSync(path.join(projectRoot, assetPath.slice(1)));
  if (!textExtensions.has(path.extname(assetPath))) {
    return content;
  }

  return Buffer.from(content.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}

function createRevision(assetList) {
  const hash = crypto.createHash("sha256");

  for (const assetPath of assetList) {
    hash.update(assetPath);
    hash.update("\n");
    hash.update(readAssetForRevision(assetPath));
    hash.update("\n");
  }

  return hash.digest("hex").slice(0, 12);
}

function buildManifestContent() {
  const assets = buildAssetList();
  const manifest = {
    version: getReleaseVersion(),
    revision: createRevision(assets),
    assets,
  };

  return `self.__OSATS_SW_MANIFEST = ${JSON.stringify(manifest, null, 2)};\n`;
}

const nextContent = buildManifestContent();

if (shouldCheck) {
  const currentContent = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").replace(/\r\n/g, "\n") : "";

  if (currentContent !== nextContent) {
    process.stderr.write("Service worker manifest is out of date. Run npm run sw:generate.\n");
    process.exit(1);
  }

  process.stdout.write("Service worker manifest is up to date.\n");
  process.exit(0);
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, nextContent);
process.stdout.write(`Wrote ${path.relative(projectRoot, outputPath).replace(/\\/g, "/")}\n`);
