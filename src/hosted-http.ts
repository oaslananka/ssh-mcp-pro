import { validateHostedConfig } from "./hosted-config.js";

const args = process.argv.slice(2);
try {
  if (args.some((arg) => arg !== "--container" && arg !== "--check")) {
    throw new Error("Unknown hosted deployment option");
  }
  validateHostedConfig(process.env, args.includes("--container"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Hosted configuration validation failed");
  process.exit(1);
}

if (!args.includes("--check")) await import("./render-http.js");
