// Only the user's button click requests a local connectivity check.
const runtime = (globalThis.browser ?? globalThis.chrome).runtime;
const button = document.querySelector("#check");
const status = document.querySelector("#status");

async function check() {
  button.disabled = true;
  status.textContent = "Checking the local agent…";
  try {
    let reply;
    if (globalThis.browser) {
      reply = await runtime.sendMessage({ type: "localAgent.check" });
    } else {
      reply = await new Promise((resolve, reject) => {
        runtime.sendMessage({ type: "localAgent.check" }, (value) => {
          if (runtime.lastError) reject(new Error("Local connection failed"));
          else resolve(value);
        });
      });
    }
    const connected =
      reply !== null &&
      typeof reply === "object" &&
      !Array.isArray(reply) &&
      Object.keys(reply).length === 2 &&
      reply.connected === true &&
      reply.browserAccess === false;
    status.textContent = connected
      ? "Local agent reachable. Browser access is not enabled."
      : "Local agent unavailable. Browser access is not enabled.";
  } catch {
    status.textContent = "Local agent unavailable. Browser access is not enabled.";
  } finally {
    button.disabled = false;
  }
}

button.addEventListener("click", (event) => {
  if (event.isTrusted) void check();
});
