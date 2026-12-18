// Bundles the RLM chat engine: `prime-agent` (built from a pinned commit), its Python kernel
// sources `prime-agent-runtime` and bundled `skills/` (same commit, shipped as resources) and `uv` (pinned release,
// SHA-256 verified). Prime finds `uv` on PATH; the app puts the sidecar directory first.
// Without `prime-agent-runtime` the kernel cannot be installed: it is not on any package registry.
// Without `skills/` the kernel lacks agent_message, edit, compact, goal, websearch...
//
// Opt-in because compiling Prime takes minutes: runs only when CLAAKECODE_BUNDLE_PRIME=1
// (release CI) or when invoked directly with --force.
import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export const PRIME_REPO = "https://github.com/WilliamPeynichou/prime-agent.git";
export const PRIME_SHA = "2f819435183e69899a92e759ad92160f020ea7e6";
export const UV_VERSION = "0.12.22";
const UV_SHA256 = {
  "aarch64-apple-darwin": "5d714de09501a59393ceca78f4bc232a50478729640d251907160299b2a93ddd",
  "x86_64-apple-darwin": "1b8a5b316883df2daf20fb9a446e5b230e01d947d57aba2694977c5ac5a7e98c",
  "x86_64-unknown-linux-gnu": "b9980552309f09c15172b8be828555e375097f16deb459795ce7bfd200380f0b",
  "aarch64-unknown-linux-gnu": "6f66a14e8239871fb477f9746c941fedfa77e8fe28a8bc7c07e1dc7f53a66712",
  "x86_64-pc-windows-msvc": "ea1397797a0ca15f63516dd0f49c2dde9776db9be5861cab152ebe8ad199894d",
};

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const binariesDir = path.join(projectRoot, "src-tauri", "binaries");
const runtimeDir = path.join(projectRoot, "src-tauri", "prime", "prime-agent-runtime");
const skillsDir = path.join(projectRoot, "src-tauri", "prime", "skills");
export const PRIME_LICENSE_SOURCE = path.join(projectRoot, "src-tauri", "bundled-skills", "_licenses", "prime-agent-MIT.txt");
export const PRIME_LICENSE_DEST = path.join(projectRoot, "src-tauri", "prime", "LICENSE");

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.env.CLAAKECODE_BUNDLE_PRIME === "1" || process.argv.includes("--force")) {
    await preparePrime();
  } else {
    console.log("prime sidecar skipped (set CLAAKECODE_BUNDLE_PRIME=1 to bundle the RLM engine)");
  }
}

export async function preparePrime() {
  await fs.mkdir(binariesDir, { recursive: true });
  const triples = targetTriples();
  for (const triple of triples) {
    await ensureUv(triple);
    await ensurePrime(triple);
  }
  await ensureRuntime();
  await ensureSkills();
  await ensureLicense();
  if (process.platform === "darwin") {
    for (const name of ["uv", "prime-agent"]) {
      await lipo(name, triples);
    }
  }
}

export function targetTriples() {
  if (process.platform === "darwin") return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  if (process.platform === "linux") {
    if (process.arch === "x64") return ["x86_64-unknown-linux-gnu"];
    if (process.arch === "arm64") return ["aarch64-unknown-linux-gnu"];
  }
  if (process.platform === "win32" && process.arch === "x64") return ["x86_64-pc-windows-msvc"];
  throw new Error(`No prime sidecar target for ${process.platform}/${process.arch}`);
}

function exe(triple) {
  return triple.includes("windows") ? ".exe" : "";
}

/** Tauri's externalBin naming: `<name>-<target triple>[.exe]`. */
function outputPath(name, triple) {
  return path.join(binariesDir, `${name}-${triple}${exe(triple)}`);
}

async function ensureUv(triple) {
  const out = outputPath("uv", triple);
  if (await isFile(out)) return console.log(`uv already present: ${triple}`);
  // Windows releases are zips with uv.exe at the root; the others are tarballs with a directory.
  const archive = `uv-${triple}.${triple.includes("windows") ? "zip" : "tar.gz"}`;
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${archive}`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`failed to download ${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== UV_SHA256[triple]) {
    throw new Error(`uv checksum mismatch for ${triple}: got ${digest}`);
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "claakecode-uv-"));
  await fs.writeFile(path.join(tmp, archive), bytes);
  // bsdtar reads zips too; on Windows call the system one, Git's GNU tar may come first on PATH.
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  await execFile(tar, ["-xf", path.join(tmp, archive), "-C", tmp]);
  const extracted = triple.includes("windows") ? path.join(tmp, "uv.exe") : path.join(tmp, `uv-${triple}`, "uv");
  await fs.copyFile(extracted, out);
  await fs.chmod(out, 0o755);
  await fs.rm(tmp, { recursive: true, force: true });
  console.log(`prepared ${path.relative(projectRoot, out)}`);
}

async function ensurePrime(triple) {
  const out = outputPath("prime-agent", triple);
  if (await hasPinnedPrime(out)) return console.log(`prime-agent already present: ${triple}`);
  const src = await primeSource();
  // Prime's release profile keeps debuginfo (~2x size); strip it for the bundle only.
  await run("cargo", ["build", "--release", "--locked", "-p", "pa-cli", "--bin", "prime-agent", "--target", triple], src, {
    CARGO_PROFILE_RELEASE_DEBUG: "0",
    CARGO_PROFILE_RELEASE_STRIP: "symbols",
  });
  await fs.copyFile(path.join(src, "target", triple, "release", `prime-agent${exe(triple)}`), out);
  await fs.chmod(out, 0o755);
  await fs.writeFile(`${out}.prime-sha`, `${PRIME_SHA}\n`);
  console.log(`prepared ${path.relative(projectRoot, out)}`);
}

async function hasPinnedPrime(out) {
  const sha = await fs.readFile(`${out}.prime-sha`, "utf8").catch(() => "");
  return sha.trim() === PRIME_SHA && await isFile(out);
}

/** Pinned Prime checkout: CLAAKECODE_PRIME_SRC, or a shallow clone in the temp dir. */
async function primeSource() {
  const src = process.env.CLAAKECODE_PRIME_SRC ?? path.join(os.tmpdir(), `claakecode-prime-${PRIME_SHA.slice(0, 12)}`);
  if (!(await isFile(path.join(src, "Cargo.toml")))) {
    await run("git", ["init", "-q", src]);
    await run("git", ["-C", src, "fetch", "--depth", "1", PRIME_REPO, PRIME_SHA]);
    await run("git", ["-C", src, "checkout", "-q", "FETCH_HEAD"]);
  }
  const { stdout } = await execFile("git", ["-C", src, "rev-parse", "HEAD"]);
  if (stdout.trim() !== PRIME_SHA) {
    throw new Error(`prime sources at ${src} are ${stdout.trim()}, expected pinned ${PRIME_SHA}`);
  }
  return src;
}

/** Python sources of the kernel, copied from the same pinned commit as the binary. */
async function ensureRuntime() {
  const stamp = path.join(runtimeDir, ".prime-sha");
  const current = await fs.readFile(stamp, "utf8").catch(() => "");
  if (current.trim() === PRIME_SHA && (await isFile(path.join(runtimeDir, "pyproject.toml")))) {
    return console.log("prime-agent-runtime already present");
  }
  const from = path.join(await primeSource(), "prime-agent-runtime");
  await fs.rm(runtimeDir, { recursive: true, force: true });
  await fs.mkdir(runtimeDir, { recursive: true });
  for (const entry of ["pyproject.toml", "uv.lock", "src"]) {
    await fs.cp(path.join(from, entry), path.join(runtimeDir, entry), {
      recursive: true,
      filter: (file) => !file.includes("__pycache__"),
    });
  }
  await fs.writeFile(stamp, `${PRIME_SHA}\n`);
  console.log(`prepared ${path.relative(projectRoot, runtimeDir)}`);
}

/** Prime's bundled executable skills, copied from the same pinned commit. */
async function ensureSkills() {
  const stamp = path.join(skillsDir, ".prime-sha");
  const current = await fs.readFile(stamp, "utf8").catch(() => "");
  if (current.trim() === PRIME_SHA && (await isFile(path.join(skillsDir, "agent-message", "SKILL.md")))) {
    return console.log("prime skills already present");
  }
  await fs.rm(skillsDir, { recursive: true, force: true });
  await fs.cp(path.join(await primeSource(), "skills"), skillsDir, {
    recursive: true,
    filter: (file) => !file.includes("__pycache__"),
  });
  await fs.writeFile(stamp, `${PRIME_SHA}\n`);
  console.log(`prepared ${path.relative(projectRoot, skillsDir)}`);
}

/** Ships prime-agent's MIT notice next to the engine; it must match the LICENSE of the pinned commit. */
async function ensureLicense() {
  const committed = await fs.readFile(PRIME_LICENSE_SOURCE, "utf8");
  const upstream = await fs.readFile(path.join(await primeSource(), "LICENSE"), "utf8");
  if (upstream !== committed) {
    throw new Error(`LICENSE of prime-agent ${PRIME_SHA} differs from ${path.relative(projectRoot, PRIME_LICENSE_SOURCE)}: review it, then update that file`);
  }
  await fs.mkdir(path.dirname(PRIME_LICENSE_DEST), { recursive: true });
  await fs.writeFile(PRIME_LICENSE_DEST, committed);
  console.log(`prepared ${path.relative(projectRoot, PRIME_LICENSE_DEST)}`);
}

async function lipo(name, triples) {
  const out = outputPath(name, "universal-apple-darwin");
  const prime = name === "prime-agent";
  if (prime ? await hasPinnedPrime(out) : await isFile(out)) return;
  await execFile("lipo", ["-create", "-output", out, ...triples.map((t) => outputPath(name, t))]);
  await fs.chmod(out, 0o755);
  if (prime) await fs.writeFile(`${out}.prime-sha`, `${PRIME_SHA}\n`);
  console.log(`prepared ${path.relative(projectRoot, out)}`);
}

function run(cmd, args, cwd, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...extraEnv } });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`))));
  });
}

async function isFile(p) {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}
