/**
 * Mount the local consent view. The production entrypoint must supply an
 * extension-owned controller and trusted, fresh adapter snapshots.
 * No network access, page scripts, extension permissions or remote commands
 * are implemented by this view. Do not mount it in an untrusted page.
 */
export function mountConsentPanel(root, controller, getCurrent) {
  const el = (id) => {
    const value = root.querySelector("#" + id);
    if (!value) throw new Error("Missing consent panel element");
    return value;
  };
  const availability = el("availability");
  const review = el("review");
  const approve = el("approve");
  const cancel = el("cancel");
  const stop = el("stop");
  const status = el("share-status");
  const details = el("details");
  const unavailable = el("unavailable");
  const controls = el("review-controls");
  const active = el("active-controls");
  const countdown = el("countdown");
  const connection = el("connection");
  const origin = el("origin");
  let previousKind;
  let shownOffer;
  let closed = false;
  let notice = "";

  function current() {
    try {
      return getCurrent();
    } catch {
      controller.stop();
      return undefined;
    }
  }

  function updateOffer(state) {
    if (state.kind === "unavailable") {
      shownOffer = undefined;
      origin.textContent = "";
      connection.textContent = "";
      countdown.textContent = "–";
      return;
    }
    connection.textContent = state.offer.connectionLabel;
    origin.textContent = state.offer.origin;
    shownOffer = state.offer;
    if (state.kind === "sharing") {
      const seconds = Math.ceil(state.remainingMs / 1000);
      countdown.textContent =
        String(Math.floor(seconds / 60)).padStart(2, "0") +
        ":" +
        String(seconds % 60).padStart(2, "0");
    }
  }

  function refresh() {
    if (closed) return;
    const candidate = current();
    const state = controller.status(candidate);
    const sharing = state.kind === "sharing";
    const ready = state.kind === "ready";
    const changed = previousKind !== state.kind;
    root.querySelector(".status").dataset.state = state.kind;
    if (changed) {
      let label = "Not sharing";
      if (sharing) label = "Sharing · read-only";
      else if (ready) label = "Review before sharing";
      status.textContent = label;
    }
    unavailable.hidden = sharing || ready;
    details.hidden = !sharing && !ready;
    controls.hidden = !ready;
    active.hidden = !sharing;
    review.disabled = !candidate;
    if (!candidate) notice = "";
    if (previousKind === "sharing" && state.kind === "unavailable" && candidate && !notice) {
      notice = "Sharing ended. Review the selected tab to start a new session.";
    }
    availability.textContent =
      notice ||
      (candidate
        ? "Review the selected tab and AI connection before granting access."
        : "Connect an authorized AI client and select a tab to review sharing.");
    updateOffer(state);
    previousKind = state.kind;
    return state;
  }

  function handleReview(event) {
    if (!event.isTrusted || closed) return;
    const candidate = current();
    notice =
      candidate && !controller.present(candidate)
        ? "This tab or connection is not eligible for sharing. Check device permissions and allowed sites."
        : "";
    const state = refresh();
    if (state?.kind === "ready") {
      root.querySelector('input[name="duration"][value="5"]').checked = true;
      root.querySelector('input[name="duration"][value="5"]').focus();
    }
  }
  function handleApprove(event) {
    if (!event.isTrusted || closed || !shownOffer) return;
    const selected = root.querySelector('input[name="duration"]:checked');
    if (selected && controller.approve(shownOffer, Number(selected.value), current())) {
      refresh();
      stop.focus();
    } else {
      refresh();
    }
  }
  function handleStop() {
    notice = "";
    controller.stop();
    refresh();
    if (!review.disabled) review.focus();
  }
  review.addEventListener("click", handleReview);
  approve.addEventListener("click", handleApprove);
  cancel.addEventListener("click", handleStop);
  stop.addEventListener("click", handleStop);
  const timer = setInterval(refresh, 1000);
  refresh();
  return {
    refresh,
    dispose() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      controller.stop();
      review.removeEventListener("click", handleReview);
      approve.removeEventListener("click", handleApprove);
      cancel.removeEventListener("click", handleStop);
      stop.removeEventListener("click", handleStop);
    },
  };
}
