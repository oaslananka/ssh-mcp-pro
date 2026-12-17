// Page inspection tools built on the DevTools protocol: console and network
// capture, JavaScript dialogs, PDF export, device emulation and evaluate. The
// caller (advanced.js) has already checked the server grant, the pause switch
// and the profile's Full access switch, and owns the debugger attachment.
export const INSPECT_TOOLS = new Set([
  "browser_capture",
  "browser_dialog",
  "browser_pdf",
  "browser_emulate",
  "browser_evaluate",
]);

const KINDS = ["console", "network", "errors", "dialogs"];
const MAX_ENTRIES = 300;
const MAX_PENDING = 500;
const TEXT_LIMIT = 500;
const PDF_LIMIT = 700_000;
const RESULT_LIMIT = 100_000;
const ENABLE_WAIT_MS = 1500;

function reject(message) {
  throw new Error(message);
}

function integerId(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) reject(`${label} must be a non-negative integer`);
  return value;
}

function number(value, label, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
    reject(`${label} must be a number between ${min} and ${max}`);
  return value;
}

const clip = (value, limit = TEXT_LIMIT) => String(value ?? "").slice(0, limit);

// Headers, bodies and cookies are never stored: only what is needed to see what happened.
function remoteValue(item) {
  if (item === undefined || item === null) return "";
  if ("value" in item)
    return typeof item.value === "string" ? item.value : JSON.stringify(item.value);
  return item.description ?? item.type ?? "";
}

function push(state, entry) {
  state.entries.push({ seq: ++state.seq, t: Date.now(), ...entry });
  if (state.entries.length > MAX_ENTRIES) {
    state.entries.shift();
    state.dropped += 1;
  }
}

function userAgentOverride(value) {
  if (typeof value !== "string" || !/^[\x20-\x7e]{1,512}$/u.test(value))
    reject("user_agent must be 1 to 512 printable ASCII characters");
  return { userAgent: value };
}

function geolocationOverride(value) {
  const place = value ?? {};
  return {
    latitude: number(place.latitude, "latitude", -90, 90),
    longitude: number(place.longitude, "longitude", -180, 180),
    accuracy: place.accuracy === undefined ? 50 : number(place.accuracy, "accuracy", 1, 100000),
  };
}

// DevTools event -> the capture kind it belongs to and how to store it.
const EVENT_HANDLERS = new Map([
  [
    "Runtime.consoleAPICalled",
    {
      kind: "console",
      record(state, params) {
        const frame = params.stackTrace?.callFrames?.[0];
        push(state, {
          kind: "console",
          level: clip(params.type, 16),
          text: clip((params.args ?? []).map(remoteValue).join(" ")),
          url: clip(frame?.url, 300),
          line: frame?.lineNumber ?? null,
        });
      },
    },
  ],
  [
    "Log.entryAdded",
    {
      kind: "console",
      record(state, params) {
        const entry = params.entry ?? {};
        push(state, {
          kind: "console",
          level: clip(entry.level, 16),
          text: clip(entry.text),
          url: clip(entry.url, 300),
          line: entry.lineNumber ?? null,
        });
      },
    },
  ],
  [
    "Runtime.exceptionThrown",
    {
      kind: "errors",
      record(state, params) {
        const details = params.exceptionDetails ?? {};
        push(state, {
          kind: "errors",
          text: clip(details.exception?.description ?? details.text),
          url: clip(details.url, 300),
          line: details.lineNumber ?? null,
        });
      },
    },
  ],
  [
    "Page.javascriptDialogOpening",
    {
      kind: "dialogs",
      record(state, params) {
        state.dialog = {
          type: clip(params.type, 16),
          message: clip(params.message),
          default_prompt: clip(params.defaultPrompt, 200),
        };
        push(state, { kind: "dialogs", event: "opened", ...state.dialog });
      },
    },
  ],
  [
    "Page.javascriptDialogClosed",
    {
      kind: "dialogs",
      record(state, params) {
        state.dialog = null;
        push(state, { kind: "dialogs", event: "closed", accepted: params.result === true });
      },
    },
  ],
]);

export function createInspector(cdp) {
  const captures = new Map();
  // tabId -> names of the settings applied, so a reset undoes exactly those.
  const emulating = new Map();

  function onEvent(tabId, method, params) {
    const state = captures.get(tabId);
    if (!state) return;
    if (method.startsWith("Network.")) {
      if (state.kinds.has("network")) onNetwork(state, method, params);
      return;
    }
    const handler = EVENT_HANDLERS.get(method);
    if (handler && state.kinds.has(handler.kind)) handler.record(state, params);
  }

  function onNetwork(state, method, params) {
    const id = params.requestId;
    if (method === "Network.requestWillBeSent") {
      if (state.pending.size >= MAX_PENDING)
        state.pending.delete(state.pending.keys().next().value);
      state.pending.set(id, {
        kind: "network",
        method: clip(params.request?.method, 16),
        url: clip(params.request?.url, 300),
        resource: clip(params.type, 32),
        status: null,
        mime: "",
      });
      return;
    }
    const request = state.pending.get(id);
    if (!request) return;
    if (method === "Network.responseReceived") {
      request.status = params.response?.status ?? null;
      request.mime = clip(params.response?.mimeType, 80);
    } else if (method === "Network.loadingFinished") {
      state.pending.delete(id);
      push(state, { ...request, bytes: params.encodedDataLength ?? null });
    } else if (method === "Network.loadingFailed") {
      state.pending.delete(id);
      push(state, { ...request, error: clip(params.errorText, 120), canceled: !!params.canceled });
    }
  }

  async function capture(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    if (args.action === "start") return startCapture(tabId, args);
    if (args.action === "read") return readCapture(tabId, args);
    if (args.action === "stop") return stopCapture(tabId);
    return reject("action must be start, read or stop");
  }

  async function startCapture(tabId, args) {
    const wanted = args.kinds === undefined ? KINDS : args.kinds;
    if (
      !Array.isArray(wanted) ||
      wanted.length === 0 ||
      !wanted.every((kind) => KINDS.includes(kind))
    )
      reject(`kinds must list some of: ${KINDS.join(", ")}`);
    const kinds = new Set(wanted);
    await cdp.attach(tabId);
    cdp.hold(tabId, "capture");
    captures.set(tabId, {
      kinds,
      seq: 0,
      dropped: 0,
      entries: [],
      pending: new Map(),
      dialog: null,
    });
    try {
      if (kinds.has("console") || kinds.has("errors")) await cdp.send(tabId, "Runtime.enable");
      if (kinds.has("console")) await cdp.send(tabId, "Log.enable");
      if (kinds.has("network")) await cdp.send(tabId, "Network.enable");
      if (kinds.has("dialogs")) await cdp.send(tabId, "Page.enable");
    } catch (error) {
      await stopCapture(tabId);
      throw error;
    }
    return { tab_id: tabId, capturing: [...kinds], dropped: 0 };
  }

  function readCapture(tabId, args) {
    const state = captures.get(tabId);
    if (!state) reject("No capture is running for this tab; start one first");
    const since = args.since === undefined ? 0 : integerId(args.since, "since");
    const limit =
      args.limit === undefined ? 100 : Math.min(200, Math.max(1, integerId(args.limit, "limit")));
    if (args.kind !== undefined && !KINDS.includes(args.kind)) reject("Unknown kind");
    const matches = state.entries.filter(
      (entry) => entry.seq > since && (args.kind === undefined || entry.kind === args.kind),
    );
    const entries = matches.slice(0, limit);
    const next = entries.length ? entries.at(-1).seq : since;
    return Promise.resolve({
      tab_id: tabId,
      entries,
      next,
      more: matches.length > entries.length,
      dropped: state.dropped,
      pending_requests: state.pending.size,
      open_dialog: state.dialog,
    });
  }

  async function stopCapture(tabId) {
    const state = captures.get(tabId);
    captures.delete(tabId);
    if (state) {
      for (const method of ["Page.disable", "Network.disable", "Log.disable", "Runtime.disable"]) {
        await cdp.send(tabId, method).catch(() => undefined);
      }
    }
    cdp.unhold(tabId, "capture");
    await cdp.release(tabId);
    return { tab_id: tabId, stopped: true };
  }

  async function dialog(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    if (args.action !== "accept" && args.action !== "dismiss")
      reject("action must be accept or dismiss");
    if (
      args.prompt_text !== undefined &&
      (typeof args.prompt_text !== "string" || args.prompt_text.length > 2000)
    )
      reject("prompt_text must be a string of at most 2000 characters");
    await cdp.attach(tabId);
    try {
      // A blocked page cannot answer Page.enable, and a running capture already enabled it.
      if (!captures.get(tabId)?.kinds.has("dialogs")) {
        await Promise.race([
          cdp.send(tabId, "Page.enable"),
          new Promise((done) => setTimeout(done, ENABLE_WAIT_MS)),
        ]).catch(() => undefined);
      }
      await cdp
        .send(tabId, "Page.handleJavaScriptDialog", {
          accept: args.action === "accept",
          ...(args.prompt_text === undefined ? {} : { promptText: args.prompt_text }),
        })
        .catch((error) => {
          if (/No dialog is showing/iu.test(String(error?.message)))
            reject(
              "The debugger does not know of an open dialog. Start browser_capture with kinds dialogs before the page opens one.",
            );
          throw error;
        });
    } finally {
      await cdp.release(tabId);
    }
    return { tab_id: tabId, handled: args.action };
  }

  async function pdf(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    const params = {
      landscape: args.landscape === true,
      printBackground: args.print_background !== false,
      scale: args.scale === undefined ? 1 : number(args.scale, "scale", 0.1, 2),
    };
    if (args.page_ranges !== undefined) {
      if (typeof args.page_ranges !== "string" || !/^[0-9,\- ]{1,64}$/u.test(args.page_ranges))
        reject("page_ranges must look like 1-3,5");
      params.pageRanges = args.page_ranges;
    }
    await cdp.attach(tabId);
    try {
      const { data } = await cdp.send(tabId, "Page.printToPDF", params);
      if (typeof data !== "string") reject("The browser returned no PDF");
      if (data.length > PDF_LIMIT)
        reject("The PDF is too large to return; use page_ranges or a smaller scale");
      return {
        tab_id: tabId,
        mime_type: "application/pdf",
        bytes: Math.floor((data.length * 3) / 4),
        data,
      };
    } finally {
      await cdp.release(tabId);
    }
  }

  async function emulate(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    await cdp.attach(tabId);
    const applied = [];
    try {
      if (args.reset === true) return await resetEmulation(tabId);
      await applyEmulation(tabId, args, applied);
    } catch (error) {
      if (!emulating.has(tabId)) await cdp.release(tabId);
      throw error;
    }
    if (applied.length === 0) {
      if (!emulating.has(tabId)) await cdp.release(tabId);
      reject(
        "Nothing to emulate; set a viewport, user agent, location, colour scheme or network option",
      );
    }
    const all = new Set([...(emulating.get(tabId) ?? []), ...applied]);
    emulating.set(tabId, all);
    cdp.hold(tabId, "emulate");
    return { tab_id: tabId, applied: [...all], active: true };
  }

  async function applyEmulation(tabId, args, applied) {
    const send = async (name, method, params) => {
      await cdp.send(tabId, method, params);
      applied.push(name);
    };
    if (args.width !== undefined || args.height !== undefined) {
      await send("viewport", "Emulation.setDeviceMetricsOverride", {
        width: Math.round(number(args.width, "width", 100, 10000)),
        height: Math.round(number(args.height, "height", 100, 10000)),
        deviceScaleFactor:
          args.device_scale_factor === undefined
            ? 1
            : number(args.device_scale_factor, "device_scale_factor", 0.5, 5),
        mobile: args.mobile === true,
      });
    }
    if (args.user_agent !== undefined) {
      await send(
        "user_agent",
        "Emulation.setUserAgentOverride",
        userAgentOverride(args.user_agent),
      );
    }
    if (args.geolocation !== undefined) {
      await send(
        "geolocation",
        "Emulation.setGeolocationOverride",
        geolocationOverride(args.geolocation),
      );
    }
    if (args.color_scheme !== undefined) {
      if (args.color_scheme !== "light" && args.color_scheme !== "dark")
        reject("color_scheme must be light or dark");
      await send("color_scheme", "Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: args.color_scheme }],
      });
    }
    if (args.offline !== undefined || args.network !== undefined) {
      const network = args.network ?? {};
      const kbps = (value, label) =>
        value === undefined ? -1 : Math.round(number(value, label, 1, 1_000_000) * 128);
      await send("network", "Network.emulateNetworkConditions", {
        offline: args.offline === true,
        latency:
          network.latency_ms === undefined ? 0 : number(network.latency_ms, "latency_ms", 0, 60000),
        downloadThroughput: kbps(network.download_kbps, "download_kbps"),
        uploadThroughput: kbps(network.upload_kbps, "upload_kbps"),
      });
    }
  }

  async function resetEmulation(tabId) {
    const undo = new Map([
      ["viewport", ["Emulation.clearDeviceMetricsOverride", {}]],
      ["user_agent", ["Emulation.setUserAgentOverride", { userAgent: "" }]],
      ["geolocation", ["Emulation.clearGeolocationOverride", {}]],
      ["color_scheme", ["Emulation.setEmulatedMedia", { features: [] }]],
      [
        "network",
        [
          "Network.emulateNetworkConditions",
          { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        ],
      ],
    ]);
    const failed = [];
    for (const name of emulating.get(tabId) ?? []) {
      const step = undo.get(name);
      if (!step) continue;
      const [method, params] = step;
      await cdp.send(tabId, method, params).catch(() => failed.push(name));
    }
    emulating.delete(tabId);
    cdp.unhold(tabId, "emulate");
    await cdp.release(tabId);
    if (failed.length) reject(`Could not restore: ${failed.join(", ")}; the tab was released`);
    return { tab_id: tabId, applied: [], active: false };
  }

  async function evaluate(args) {
    const tabId = integerId(args.tab_id, "tab_id");
    if (
      typeof args.expression !== "string" ||
      args.expression.length === 0 ||
      args.expression.length > 20000
    )
      reject("expression must contain 1 to 20000 characters");
    const timeout =
      args.timeout_ms === undefined ? 10000 : number(args.timeout_ms, "timeout_ms", 100, 30000);
    await cdp.attach(tabId);
    try {
      const { result, exceptionDetails } = await cdp.send(tabId, "Runtime.evaluate", {
        expression: args.expression,
        awaitPromise: args.await_promise !== false,
        returnByValue: true,
        userGesture: true,
        timeout,
      });
      if (exceptionDetails) {
        return {
          tab_id: tabId,
          ok: false,
          error: clip(exceptionDetails.exception?.description ?? exceptionDetails.text, 2000),
        };
      }
      const value = result?.value === undefined ? null : result.value;
      const size = JSON.stringify(value)?.length ?? 0;
      if (size > RESULT_LIMIT) reject("The result is too large; return less data");
      return { tab_id: tabId, ok: true, type: clip(result?.type, 32), value };
    } finally {
      await cdp.release(tabId);
    }
  }

  return {
    run(tool, args) {
      if (tool === "browser_capture") return capture(args);
      if (tool === "browser_dialog") return dialog(args);
      if (tool === "browser_pdf") return pdf(args);
      if (tool === "browser_emulate") return emulate(args);
      if (tool === "browser_evaluate") return evaluate(args);
      return Promise.reject(new Error("Not permitted"));
    },
    onEvent,
    forget(tabId) {
      captures.delete(tabId);
      emulating.delete(tabId);
    },
  };
}
