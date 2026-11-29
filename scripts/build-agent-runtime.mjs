#!/usr/bin/env node
import { isBuiltin } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { build } from "vite";

const destination = resolve(process.argv[2] ?? "artifacts");
const { version } = JSON.parse(await readFile("package.json", "utf8"));
if (
  typeof version !== "string" ||
  !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u.test(version)
) {
  throw new Error("Runtime build requires a stable package version");
}
const filename = "ssh-mcp-pro-agent-" + version + ".mjs";
const result = await build({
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
const notices = (await readFile("LICENSE", "utf8")) + "\n" + String(licenses.source);
const comment = notices
  .replaceAll("\r\n", "\n")
  .split("\n")
  .map((line) => "// " + line)
  .join("\n");
const code = chunk.code.replace(/^#![^\n]*\n/u, "");
await mkdir(destination, { recursive: true });
await writeFile(join(destination, filename), "#!/usr/bin/env node\n" + comment + "\n" + code, {
  flag: "wx",
  mode: 0o600,
});
console.log("Built standalone agent runtime " + filename);
