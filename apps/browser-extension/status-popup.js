// Only the user's button click requests a local connectivity check.
const runtime = (globalThis.browser ?? globalThis.chrome).runtime;
const button = document.querySelector("#check");
const status = document.querySelector("#status");

const unavailable = "Local agent unavailable. Browser access is not enabled.";

function displayResult(reply) {
  const connected =
    reply !== null &&
    typeof reply === "object" &&
    !Array.isArray(reply) &&
    Object.keys(reply).length === 2 &&
    reply.connected === true &&
    reply.browserAccess === false;
  status.textContent = connected
    ? "Local agent reachable. Browser access is not enabled."
    : unavailable;
  button.disabled = false;
}

function displayFailure() {
  status.textContent = unavailable;
  button.disabled = false;
}

function check() {
  button.disabled = true;
  status.textContent = "Checking the local agent…";
  try {
    if (globalThis.browser) {
      // Handle success and rejection explicitly; no detached async task.
      void runtime.sendMessage({ type: "localAgent.check" }).then(displayResult, displayFailure);
    } else {
      runtime.sendMessage({ type: "localAgent.check" }, (reply) => {
        if (runtime.lastError) {
          displayFailure();
          return;
        }
        displayResult(reply);
      });
    }
  } catch {
    displayFailure();
  }
}

button.addEventListener("click", (event) => {
  if (event.isTrusted) check();
});
