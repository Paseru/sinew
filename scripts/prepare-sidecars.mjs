import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const RG_VERSION = "14.1.1";
// SHA-256 of each release archive and of the rg binary inside it, per archive triple.
const RG_SHA256 = {
  "x86_64-pc-windows-msvc": {
    archive: "d0f534024c42afd6cb4d38907c25cd2b249b79bbe6cc1dbee8e3e37c2b6e25a1",
    binary: "f162b54de2adfc72d78adb1dbada2dedda111ae0a5e2f6e9500f4f909664c5d2",
  },
  "x86_64-apple-darwin": {
    archive: "fc87e78f7cb3fea12d69072e7ef3b21509754717b746368fd40d88963630e2b3",
    binary: "923dcc25cab57d33f4e7dd0476d4b74a554401a38817e246a8d6101dcd51c50f",
  },
  "aarch64-apple-darwin": {
    archive: "24ad76777745fbff131c8fbc466742b011f925bfa4fffa2ded6def23b5b937be",
    binary: "0e0cb83f5195f1f51bb8feef1fff5b0b171e82bd1db6bd35deee701a3e7102f8",
  },
  "x86_64-unknown-linux-musl": {
    archive: "4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e",
    binary: "f401154e2393f9002ac77e419f9ee5521c18f4f8cd3e32293972f493ba06fce7",
  },
  "aarch64-unknown-linux-gnu": {
    archive: "c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f",
    binary: "e07d5c85fa9ca740ff4ab8bbac60a1e11c7a5ce242435f7820a03f7c20ef6276",
  },
};
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const binariesDir = path.join(projectRoot, "src-tauri", "binaries");

await main();

async function main() {
  await fs.mkdir(binariesDir, { recursive: true });
  const targets = sidecarTargets();
  for (const target of targets.filter((target) => !target.universal)) {
    await ensureRipgrepTarget(target);
  }
  for (const target of targets.filter((target) => target.universal)) {
    await ensureUniversalTarget(target);
  }
}

function sidecarTargets() {
  if (process.platform === "win32") {
    return [
      {
        archiveTriple: "x86_64-pc-windows-msvc",
        outputTriple: "x86_64-pc-windows-msvc",
        archiveExt: "zip",
        executable: "rg.exe",
        outputExt: ".exe",
      },
    ];
  }

  if (process.platform === "darwin") {
    const x64 = {
      archiveTriple: "x86_64-apple-darwin",
      outputTriple: "x86_64-apple-darwin",
      archiveExt: "tar.gz",
      executable: "rg",
      outputExt: "",
    };
    const arm64 = {
      archiveTriple: "aarch64-apple-darwin",
      outputTriple: "aarch64-apple-darwin",
      archiveExt: "tar.gz",
      executable: "rg",
      outputExt: "",
    };
    return [
      x64,
      arm64,
      {
        universal: true,
        outputTriple: "universal-apple-darwin",
        outputExt: "",
        inputs: [x64, arm64],
      },
    ];
  }

  if (process.platform === "linux") {
    if (process.arch === "x64") {
      return [
        {
          archiveTriple: "x86_64-unknown-linux-musl",
          outputTriple: "x86_64-unknown-linux-gnu",
          archiveExt: "tar.gz",
          executable: "rg",
          outputExt: "",
        },
      ];
    }
    if (process.arch === "arm64") {
      return [
        {
          archiveTriple: "aarch64-unknown-linux-gnu",
          outputTriple: "aarch64-unknown-linux-gnu",
          archiveExt: "tar.gz",
          executable: "rg",
          outputExt: "",
        },
      ];
    }
  }

  throw new Error(`No ripgrep sidecar target configured for ${process.platform}/${process.arch}`);
}

async function ensureRipgrepTarget(target) {
  const outputPath = sidecarOutputPath(target);
  const expected = RG_SHA256[target.archiveTriple];
  if (!expected) throw new Error(`no pinned SHA-256 for ripgrep ${target.archiveTriple}`);
  if ((await sha256File(outputPath)) === expected.binary) {
    console.log(`ripgrep sidecar already present: ${path.relative(projectRoot, outputPath)}`);
    return outputPath;
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "claakecode-rg-"));
  const archiveName = `ripgrep-${RG_VERSION}-${target.archiveTriple}.${target.archiveExt}`;
  const archivePath = path.join(tempRoot, archiveName);
  const extractDir = path.join(tempRoot, "extract");
  const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${archiveName}`;

  console.log(`downloading ${archiveName}`);
  await download(url, archivePath, expected.archive);
  await fs.mkdir(extractDir, { recursive: true });
  await extractArchive(archivePath, extractDir, target.archiveExt);

  const extractedPath = path.join(
    extractDir,
    `ripgrep-${RG_VERSION}-${target.archiveTriple}`,
    target.executable,
  );
  const extractedDigest = await sha256File(extractedPath);
  if (extractedDigest !== expected.binary) {
    throw new Error(`ripgrep binary checksum mismatch for ${target.archiveTriple}: ${extractedDigest}`);
  }
  await fs.copyFile(extractedPath, outputPath);
  if (process.platform !== "win32") {
    await fs.chmod(outputPath, 0o755);
  }
  await fs.rm(tempRoot, { recursive: true, force: true });
  console.log(`prepared ${path.relative(projectRoot, outputPath)}`);
  return outputPath;
}

async function ensureUniversalTarget(target) {
  const outputPath = sidecarOutputPath(target);
  const inputPaths = target.inputs.map(sidecarOutputPath);
  await execFile("lipo", ["-create", "-output", outputPath, ...inputPaths]);
  await fs.chmod(outputPath, 0o755);
  console.log(`prepared ${path.relative(projectRoot, outputPath)}`);
  return outputPath;
}

function sidecarOutputPath(target) {
  return path.join(binariesDir, `rg-${target.outputTriple}${target.outputExt}`);
}

async function download(url, destination, expectedSha256) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`failed to download ${url}: ${response.status} ${response.statusText}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expectedSha256) {
    throw new Error(`checksum mismatch for ${url}: expected ${expectedSha256}, got ${digest}`);
  }
  await fs.writeFile(destination, bytes);
}

async function extractArchive(archivePath, extractDir, archiveExt) {
  const args = archiveExt === "zip"
    ? ["-xf", archivePath, "-C", extractDir]
    : ["-xzf", archivePath, "-C", extractDir];
  await execFile("tar", args);
}

async function sha256File(filePath) {
  try {
    return createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
  } catch {
    return null;
  }
}
