// The gateway uses the same canonical Ed25519 envelopes for native agents.
const enc = new TextEncoder();
const bytes = (value) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
const nonce = () => crypto.randomUUID();
const now = () => new Date().toISOString();
export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
      .join(",") +
    "}"
  );
}
export async function identity() {
  const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  return {
    privateKey: keys.privateKey,
    publicKey: encode(await crypto.subtle.exportKey("spki", keys.publicKey)),
  };
}
export async function sign(body, key) {
  const signature = await crypto.subtle.sign("Ed25519", key, enc.encode(canonical(body)));
  return {
    ...body,
    signature: encode(signature).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""),
  };
}
export async function serverKey(pem) {
  return crypto.subtle.importKey(
    "spki",
    bytes(
      pem.replace("-----BEGIN PUBLIC KEY-----", "").replace("-----END PUBLIC KEY-----", "").trim(),
    ),
    "Ed25519",
    false,
    ["verify"],
  );
}
function verify(message, key) {
  const { signature, ...data } = message;
  const age = Date.now() - Date.parse(data.issued_at);
  if (!Number.isFinite(age) || age < -30000 || age > 300000) throw Error("Invalid message date");
  return crypto.subtle
    .verify("Ed25519", key, bytes(signature), enc.encode(canonical(data)))
    .then((valid) => {
      if (!valid) throw Error("Invalid signature");
    });
}
export async function createChannel(pair, version, workspace, seen, review) {
  const key = await serverKey(pair.serverKey);
  const helloNonce = nonce();
  const agent = pair.agentId;
  const seal = (data) => sign({ ...data, agent_id: agent }, pair.privateKey);
  let policy;
  async function ready(message) {
    const { ready_proof: proof, policy_challenge: challenge } = message;
    for (const item of [proof, challenge]) {
      await verify(item, key);
      if (item.agent_id !== agent || item.hello_nonce !== helloNonce)
        throw Error("Invalid connection");
    }
    const hash = await crypto.subtle.digest("SHA-256", enc.encode(canonical(message.policy)));
    const digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    if (
      proof.type !== "agent.ready.proof" ||
      proof.agent_version !== version ||
      challenge.type !== "policy.challenge" ||
      digest !== challenge.policy_digest ||
      message.policy.version !== challenge.policy_version
    )
      throw Error("Invalid policy");
    policy = message.policy;
    return seal({
      type: "policy.applied",
      hello_nonce: helloNonce,
      challenge_nonce: challenge.nonce,
      policy_version: policy.version,
      policy_digest: digest,
      issued_at: now(),
    });
  }
  let actions = Promise.resolve();
  async function handle(message) {
    if (message.type === "browser.pong") return;
    if (message.agent_id !== agent) throw Error("Unexpected device");
    if (message.type === "agent.ready" && !policy) return ready(message);
    const round = review?.round();
    await verify(message, key);
    if (message.type === "browser.site.decision") {
      if (!policy || !review) throw Error("No pending site review");
      review.finish(message);
      return;
    }
    if (message.type === "policy.update") {
      // On reconnect the server may replay a missed update before its nonce-bound ready proof.
      if (!policy) return;
      throw Error("Policy changed");
    }
    acceptRequest(message);
    // Only tool execution waits. Heartbeats and verified decisions stay responsive.
    actions = actions.then(() => runRequest(message, round === null || round !== review?.round()));
    return actions;
  }
  function acceptRequest(message) {
    if (
      !policy ||
      message.type !== "action.request" ||
      message.policy_version !== policy.version ||
      !/^con_[a-f0-9]{32}$/u.test(message.connection_id) ||
      !Number.isSafeInteger(message.grant_revision) ||
      message.grant_revision < 0 ||
      typeof message.nonce !== "string" ||
      message.nonce.length < 16 ||
      !(Date.parse(message.deadline) > Date.now())
    )
      throw Error("Invalid request");
    for (const [id, deadline] of seen) if (deadline <= Date.now()) seen.delete(id);
    if (seen.has(message.nonce) || seen.size >= 1000) throw Error("Repeated request");
    seen.set(message.nonce, Date.parse(message.deadline));
  }
  function runRequest(message, queuedDuringReview) {
    const result = {
      type: "action.result",
      action_id: message.action_id,
      nonce: nonce(),
      started_at: now(),
      truncated: false,
    };
    return Promise.resolve()
      .then(() => {
        if (queuedDuringReview) throw Error("Site review in progress");
        return workspace.execute(message, policy);
      })
      .then((output) => {
        const stdout = JSON.stringify(output);
        if (enc.encode(stdout).length > policy.maxOutputBytes) throw Error("Too large");
        return { ...result, finished_at: now(), status: "ok", exit_code: 0, stdout };
      })
      .catch(() => ({
        ...result,
        finished_at: now(),
        status: "error",
        error_code: "POLICY_DENIED",
        message:
          "Check site access and connection permissions in the extension. If the site request expired, ask to open a new agent tab. Complete sensitive steps manually.",
      }))
      .then(seal);
  }
  return {
    hello: () =>
      seal({
        type: "agent.hello",
        timestamp: now(),
        nonce: helloNonce,
        agent_version: version,
        capabilities: ["browser.read", "browser.control"],
        host: { hostname: pair.alias, os: "Browser", platform: "webextension", arch: "web" },
      }),
    handle,
  };
}
