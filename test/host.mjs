// Compile the public receiver's JVM fixture. Run only inside a disposable,
// network-disabled container, with no published ports or host service mounts.
import { execFileSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import {
  writeFileSync,
  copyFileSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const image =
  "node:24-bookworm@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624";
const source = process.env.HERALD_SOURCE;
if (!source)
  throw new Error("Set HERALD_SOURCE to the Herald 0.9.0 source directory.");
const [docker, ...prefix] = (process.env.DOCKER || "docker").split(" ");
const work = mkdtempSync(join(tmpdir(), "herald-host-"));
const run = (bin, args, opts = {}) =>
  execFileSync(bin, args, { cwd: work, stdio: "inherit", ...opts });
try {
  const script = readFileSync(join(source, "tools/build.sh"), "utf8");
  const pureBlock =
    script.match(/javac -d "\$w\/test"[\s\S]*?PureTest\.java/)?.[0] || script;
  const sources = [...pureBlock.matchAll(/"\$p\/(\w+\.java)"/g)].map((m) =>
    resolve(source, "app/src/co/tbrkr/herald", m[1]),
  );
  for (const file of [
    "PureTest",
    "CompanionTest",
    "CameraDiscoveryTest",
    "AncsProtocolTest",
  ])
    sources.push(resolve(source, "app/test/co/tbrkr/herald", file + ".java"));
  const javaHome =
    process.env.JAVA_HOME ||
    dirname(
      dirname(
        realpathSync(
          execFileSync("which", ["javac"], { encoding: "utf8" }).trim(),
        ),
      ),
    );
  const java = (tool) => join(javaHome, "bin", tool);
  run(java("javac"), [
    "-d",
    "classes",
    ...sources,
    resolve("test/Receiver.java"),
  ]);
  run(java("jlink"), [
    "--add-modules",
    "java.base,java.desktop,java.net.http,jdk.crypto.ec",
    "--output",
    "jdk",
    "--no-man-pages",
    "--no-header-files",
  ]);
  const pass = randomUUID();
  writeFileSync(join(work, "store.pass"), pass, { mode: 0o600 });
  for (const name of ["Left", "Right", "Counter"])
    run(
      java("keytool"),
      [
        "-genkeypair",
        "-keystore",
        name + ".p12",
        "-storetype",
        "PKCS12",
        "-storepass:env",
        "STORE_PASS",
        "-alias",
        "test",
        "-keyalg",
        "EC",
        "-groupname",
        "secp256r1",
        "-dname",
        "CN=fixture",
        "-validity",
        "1",
      ],
      { env: { ...process.env, STORE_PASS: pass } },
    );
  run("npm", [
    "--prefix",
    work,
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "@scrypted/server@0.150.0",
    "@scrypted/core@0.3.164",
    "@scrypted/client@1.3.26",
  ]);
  mkdirSync(join(work, "plugin/dist"), { recursive: true });
  for (const file of ["package.json", "dist/plugin.zip"])
    copyFileSync(file, join(work, "plugin", file));
  copyFileSync("test/session.cjs", join(work, "session.cjs"));
  run(docker, [
    ...prefix,
    "run",
    "--rm",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--user",
    process.getuid() + ":" + process.getgid(),
    "-e",
    "HOME=/tmp",
    "-e",
    "SCRYPTED_PYTHON_PATH=/usr/bin/python3",
    "-v",
    work + ":/app:ro",
    "-w",
    "/app",
    image,
    "timeout",
    "120",
    "node",
    "session.cjs",
  ]);
} finally {
  rmSync(work, { recursive: true, force: true });
}
