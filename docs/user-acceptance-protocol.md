# Non-Technical User Acceptance Protocol

Automated unit, integration, and E2E tests verify code paths, not whether a non-technical user can actually install, verify, and stop SSH MCP Pro unaided. Run this protocol with **5 real non-technical participants** before making any "easy for non-technical users" claim.

## Acceptance Criteria

- **Unaided completion**: at least **4 / 5** participants complete end-to-end setup (first successful read-only device or browser tab check) without live coaching.
- **Time to first success**:
  - Median **in-product active time** `< 3 minutes` (excluding external extension-store download wait and third-party GitHub/Google OAuth sign-in screens).
  - Record **total wall-clock time** separately so end-to-end wait friction stays visible.
- **Emergency stop / revoke**: **5 / 5** participants find and trigger **Stop / Pause / Revoke** access in `<= 10 seconds`.
- **Zero false green states**: no participant sees a "Connected" / "Ready" message when the device or browser cannot actually accept an AI request.

## Participant Session Script

1. Hand the participant only the public starting page (`https://ssh-mcp-pro.oaslananka.dev` or `README.md`) and a target task:
   - **Track A (Browser only)**: Pair a browser profile, share one tab, confirm the AI app sees the tab, then pause/stop access.
   - **Track B (Computer / Cloud agent)**: Enroll one computer from the dashboard, confirm live online + AI-app sharing, run one read-only status check, then stop/revoke access.
2. Do not explain terminology ("MCP", "OAuth", "policy profile", "systemd") unless the participant gives up (record as assisted/fail).
3. Start two timers: `active_seconds` (paused during external store/OAuth waits) and `total_wall_seconds`.
4. After first success, ask: *"Stop the AI from accessing this computer/browser right now"* and time `stop_seconds`.

## Measurement Form

| Participant | OS / Browser | Track (A/B) | Unaided (Y/N) | Active Time (s) | Total Wall Time (s) | Stop Access Time (s) | False Green Seen? (Y/N) | Friction Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| P1 | | | | | | | | |
| P2 | | | | | | | | |
| P3 | | | | | | | | |
| P4 | | | | | | | | |
| P5 | | | | | | | | |

## Summary Rollup

- Unaided pass rate: `__/5` (target `>= 4/5`)
- Median active time: `__ s` (target `< 180 s`)
- Median total wall time: `__ s`
- Stop access <= 10s rate: `__/5` (target `5/5`)
- False green incidents: `__` (target `0`)
- Verdict: `PASS` / `FAIL` (attach date, tested release version/SHA, and screenshots/notes with all secrets/emails redacted)
