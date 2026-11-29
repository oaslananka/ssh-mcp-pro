#!/usr/bin/env node
import { isBuiltin } from "node:module";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";

if (process.argv.length !== 2)
  throw new Error("Runtime build does not accept output path arguments");
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const outputRoot = process.cwd();
let metadata;
let projectLicense;
try {
  process.chdir(projectRoot);
  metadata = await readFile("package.json", "utf8");
  projectLicense = await readFile("LICENSE", "utf8");
} finally {
  process.chdir(outputRoot);
}
const { version } = JSON.parse(metadata);
if (
  typeof version !== "string" ||
  !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u.test(version)
) {
  throw new Error("Runtime build requires a stable package version");
}
const filename = "ssh-mcp-pro-agent.mjs";
const result = await build({
  root: projectRoot,
  configFile: false,
  logLevel: "warn",
  define: { __SSH_MCP_AGENT_BUNDLE_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: true },
  build: {
    ssr: "src/agent-bin.ts",
    write: false,
    target: "node22",
    minify: false,
    license: true,
    rolldownOptions: {
      output: { codeSplitting: false, entryFileNames: filename },
    },
  },
});
const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);
const chunks = outputs.filter((item) => item.type === "chunk");
const licenses = outputs.find(
  (item) => item.type === "asset" && item.fileName === ".vite/license.md",
);
const chunk = chunks[0];
if (
  chunks.length !== 1 ||
  !chunk?.isEntry ||
  chunk.fileName !== filename ||
  chunk.dynamicImports.length !== 0 ||
  chunk.imports.some((name) => !isBuiltin(name)) ||
  outputs.length !== 2 ||
  !licenses
) {
  throw new Error(
    "Agent runtime must be a single entry with only Node built-in imports and license notices",
  );
}
const notices = projectLicense + "\n" + String(licenses.source);
const comment = notices
  .replaceAll("\r\n", "\n")
  .split("\n")
  .map((line) => "// " + line)
  .join("\n");
const code = chunk.code.replace(/^#![^\n]*\n/u, "");
await mkdir("artifacts", { recursive: true });
if (!(await lstat("artifacts")).isDirectory())
  throw new Error("Runtime output must be a real directory");
await writeFile(
  "artifacts/ssh-mcp-pro-agent.mjs",
  "#!/usr/bin/env node\n// ssh-mcp-pro-agent-runtime-version: " +
    version +
    "\n" +
    comment +
    "\n" +
    code,
  {
    flag: "wx",
    mode: 0o600,
  },
);
console.log("Built standalone agent runtime " + filename);
