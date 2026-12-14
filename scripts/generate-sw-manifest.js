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
const excludedRelativePaths = new Set([
  "assets/generated/sw-manifest.js",
  "assets/images/ogp.png",
  "assets/images/ogp_en.png",
  "assets/favicons/android-chrome-192x192.png",
  "assets/favicons/android-chrome-512x512.png",
]);
const onDemandPathPrefixes = ["assets/images/flags/", "assets/images/cryptocurrency-icons/"];

function shouldIncludeRelativePath(relativePath) {
  return !excludedRelativePaths.has(relativePath);
}

function isOnDemandRelativePath(relativePath) {
  return onDemandPathPrefixes.some((prefix) => relativePath.startsWith(prefix));
}

// 既存 manifest と順序（＝ revision）を変えないため、従来どおり localeCompare で並べる
function compareWebPaths(left, right) {
  return left.localeCompare(right);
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

function buildAssetGroups() {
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

  const assets = [];
  const onDemandAssets = [];

  for (const webPath of Array.from(files).map((absolutePath) => toWebPath(absolutePath))) {
    if (isOnDemandRelativePath(webPath.slice(1))) {
      onDemandAssets.push(webPath);
    } else {
      assets.push(webPath);
    }
  }

  assets.sort(compareWebPaths);
  onDemandAssets.sort(compareWebPaths);

  return { assets, onDemandAssets };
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
// assetHashes も同じ方式で計算する。sw.js はキャッシュ時に受け取った内容から同じ方式で
// ハッシュを計算して照合するため、拡張子一覧と正規化の方法は sw.js 側と揃えること。
const textExtensions = new Set([".css", ".html", ".js", ".json", ".svg"]);

function readAssetForRevision(assetPath) {
  const content = fs.readFileSync(path.join(projectRoot, assetPath.slice(1)));
  if (!textExtensions.has(path.extname(assetPath))) {
    return content;
  }

  return Buffer.from(content.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
}

function createRevisionAndAssetHashes(assets, onDemandAssets) {
  const allAssets = [...assets, ...onDemandAssets].sort(compareWebPaths);
  const revisionHash = crypto.createHash("sha256");
  const assetHashes = {};

  for (const assetPath of allAssets) {
    const content = readAssetForRevision(assetPath);
    revisionHash.update(assetPath);
    revisionHash.update("\n");
    revisionHash.update(content);
    revisionHash.update("\n");

    assetHashes[assetPath] = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
  }

  return {
    revision: revisionHash.digest("hex").slice(0, 12),
    assetHashes,
  };
}

function buildManifestContent() {
  const { assets, onDemandAssets } = buildAssetGroups();
  const { revision, assetHashes } = createRevisionAndAssetHashes(assets, onDemandAssets);
  const manifest = {
    version: getReleaseVersion(),
    revision,
    assets,
    onDemandAssets,
    assetHashes,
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
