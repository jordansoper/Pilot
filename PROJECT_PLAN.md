# Project Plan — Pilot

> Pair your phone with your dev machines and run AI CLIs (and any shell) on
> them from anywhere. The computer runs a small daemon; the Android app is a
> remote terminal into it, reachable over your local Wi-Fi or over Tailscale.
>
> This document reflects **what is actually built today** and the roadmap from
> here. For per-OS gotchas and the manual acceptance checklist see
> [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md); for a file-by-file audit see
> [`BUILD_STATUS.md`](./BUILD_STATUS.md).

## 1. What Pilot is

A **daemon** (`pilot-cli`) runs on each computer you want to reach. A phone app
(`pilot-app`) pairs with it by scanning a QR code, then opens a terminal
(xterm.js) that streams a real PTY over a WebSocket. The shell lives on the
computer; the phone is a faithful, reconnecting view of it.

The eventual point is launching **AI CLIs** — freebuff, Claude Code, ollama —
in a chosen project folder from your phone. Today the plumbing is done and it
launches `bash`; the AI-tool launchers are the next step (§7).

## 2. Decisions locked in

| Area | Choice | Notes |
|---|---|---|
| Transport | **Tailscale + LAN**, no central server | Everything runs inside the user's own network. One pairing QR carries both the Tailscale IP and the LAN IP; the app uses whichever answers. |
| CLI runtime | **Node ≥ 20 + TypeScript** | Runs via `tsx` in dev, `node dist` in prod. (Bun was the original plan; Node won for `node-pty` stability.) |
| Android app | **React Native + Expo** (Android-first) | UI is lists/pickers + xterm.js in a `react-native-webview`. |
| Desktop app | **Electron** (`packages/desktop`) | Self-contained (forks the daemon, tray, run-at-login, tabbed UI); a Windows NSIS installer builds. Unsigned; macOS/Linux packaging unverified. §7 Phase D. |
| Terminal UI | **xterm.js in a WebView over WebSocket** | TUIs (Claude Code, etc.) are streamed faithfully as ANSI, not parsed into chat bubbles. |
| Sessions | **Persistent, server-side** | The PTY survives disconnects; the app re-attaches by id and replays scrollback. |

## 3. Architecture (as built)

```
┌──────────────────────────┐      LAN (same Wi-Fi)      ┌──────────────────────────┐
│  Android phone           │  ───── direct, fast ─────  │  Computer (Mac/Win/Linux)│
│  ┌────────────────────┐  │                            │  ┌────────────────────┐  │
│  │ Expo app           │  │   ── or ── Tailscale ───   │  │ pilot-cli (daemon) │  │
│  │  Machines          │──┼─────── (WireGuard) ────────┼──│  HTTP + WS on :7117 │  │
│  │  Sessions picker   │  │   HTTP  /api/health         │  │  SessionManager    │  │
│  │  Folder picker     │  │   HTTP  /api/sessions       │  │   └─ node-pty ×N   │  │
│  │  Terminal (xterm)  │  │   HTTP  /api/fs             │  │  loopback pair page │  │
│  └────────────────────┘  │   WS    /ws/pty (attach)    │  │  ~/.pilot/token     │  │
└──────────────────────────┘                            │  └────────────────────┘  │
                                                        └──────────────────────────┘
```

One QR pairs the machine. From then on the phone talks HTTP/WS directly to the
daemon over whichever path is up. No relay, no accounts, no server we operate.

## 4. Repo layout

pnpm monorepo (`node-linker=hoisted` — required for Expo/RN native builds):

```
pilot/
├── packages/
│   ├── shared/     # zod schemas + TS types — the single source of truth for the wire contract
│   ├── cli/        # pilot-cli daemon (Node + TS): server, sessions, launchers, pairing, token
│   ├── app/        # pilot-app (Expo / React Native, Android)
│   └── desktop/    # pilot-desktop (Electron scaffold) — launches the daemon + shows the QR
├── scripts/        # postinstall fixups (node-pty perms, Android prebuild patches)
├── PROJECT_PLAN.md · BUILD_STATUS.md · TROUBLESHOOTING.md
```

## 5. Wire contract (implemented)

All under `http://<host>:7117`, `Authorization: Bearer <token>` on everything
except the loopback pairing page. Schemas live in `@pilot/shared`.

| Endpoint | Status | Purpose |
|---|---|---|
| `GET /` (and `/pair`) | ✅ | Loopback-only HTML pairing page with a crisp SVG QR + the addresses it covers. 404 to non-loopback (the QR carries the token). |
| `GET /api/health` | ✅ | `{ version, uptimeMs, tailscaleIp, port }` — drives the online dot. |
| `GET /api/sessions` | ✅ | `{ sessions: [{ id, cwd, tool, createdMs, attached }] }` — the session picker. |
| `GET /api/fs?path=` | ✅ | `{ path, entries: [{ name, type }] }`. Allowlist rooted at `$HOME` (or `PILOT_FS_ROOT`); path-escape → 400. |
| `POST /api/fs/mkdir` | ✅ | Body `{ parent, name }` (`FsMkdirRequestSchema`). Returns `201 { path }` on success, `409` if it already exists, `400` on validation / allowlist escape, `403` on `EACCES`/`EPERM`. Drives the "+ New folder" button in the phone's folder picker. |
| `WS /ws/pty?cwd&tool&cols&rows[&session]` | ✅ | Bidirectional PTY. `session=<uuid>` re-attaches to a live session; otherwise a new one is created and its id is returned. Session/exit are **binary** control frames; PTY bytes are text. |
| `GET /api/tools` | ✅ | `{ tools: [{ id, label, available }] }` — PATH scan (PATHEXT-aware on Windows). Unavailable tools are listed, not hidden. |
| `PATCH /api/sessions/:id` | ✅ | Rename a session. |
| `DELETE /api/sessions/:id` | ✅ | Kill/close a session. |

## 6. Pairing, sessions & security

**Pairing.** The daemon persists a 32-byte token at `~/.pilot/token` (0600) and
**reuses it across restarts** — pair once, it sticks. `pilot --rotate-token`
revokes and forces a re-pair. The QR encodes `{ version, host, hosts[], port,
token, name }`; `hosts[]` carries every reachable address so one code works on
LAN and Tailscale. The nicest way to pair is opening `http://localhost:7117/`
on the computer and scanning the on-screen QR.

**Sessions.** `SessionManager` owns each PTY plus a 256 KB scrollback ring. A
dropped socket **detaches** (the shell keeps running); the app reconnects with
backoff and re-attaches by id, and the daemon replays the buffer — you land
where you left off (Termux-style). Detached sessions are reaped after 30 min
idle or on shell exit (max 24). Multiple sessions per machine run concurrently.

**Threat model.** Anyone already on your tailnet/LAN who has the token can drive
the daemon; Tailscale ACLs / your LAN keep strangers out, the bearer token keeps
other devices from impersonating your phone. Cleartext HTTP is used **inside**
the already-encrypted Tailscale/LAN path (the Android release build must opt in
via `usesCleartextTraffic` — see TROUBLESHOOTING §5); a tighter network-security
config scoped to the tailnet + LAN is a future hardening (§7).

## 7. Roadmap

Status legend: ✅ done · 🟡 partial · ⛔ not started.

### Done (the working core)

- ✅ **Scaffold + CI** — pnpm monorepo, shared zod contract, typecheck/lint/test gates.
- ✅ **Vertical slice** — pair → persistent `bash` terminal, verified end-to-end on a real phone over both LAN and Tailscale.
- ✅ **Multi-machine** — the app stores N machines; delete asks for confirmation.
- ✅ **One-QR LAN + Tailscale** — app auto-selects the reachable address and shows which it used.
- ✅ **Persistent sessions** — background/return resumes the same shell with scrollback.
- ✅ **Multiple sessions per machine** — session picker: attach to a running shell or start a new one.
- ✅ **Folder picker** — browse the machine's dirs (`$HOME` allowlist) to choose where a new session launches.
- ✅ **Settings + Reset app**, back navigation (incl. Android hardware back), status-bar layout fix.

### Phase A — AI tool launchers (daemon done; app UI missing)

- ✅ `cli`: `bash`/`claude`/`ollama`/`freebuff` launchers with PATH detection; `GET /api/tools`.
- ✅ `app`: **tool picker** (`ToolPickerScreen`) after the folder picker, with a model input for `ollama`; tool/model flow through to `/ws/pty`. Needs on-device verification.
- ⛔ Verify Claude Code's interactive first-run auth completes inside the PTY.

### Phase B — Terminal UX polish (**current focus**)

- ✅ Quick-key bar: Esc/Tab/arrows/^C/^D/Home/End/PgUp/PgDn plus sticky Ctrl/Alt (DECCKM-aware).
- ✅ xterm.js bundled into the app (`src/vendor`, `scripts/vendor-xterm.mjs`) — no CDN, works offline.
- ✅ Rename/kill a session (daemon `PATCH`/`DELETE`; confirm the app UI exposes both).
- 🟡 Copy/paste: long-press selects a line (drag extends), Copy/Paste keys in the bar via `expo-clipboard` (**run `pnpm install`, rebuild the APK**). Not yet verified on device.
- ⛔ IME / keyboard-height handling, font-size / pinch-zoom.
- ✅ Sessions persist until closed from the app (idle reaping removed; cap 64, then new sessions are refused).
- ✅ Multi-attach: phone and desktop can follow the same session live (daemon mirrors output to all clients). Desktop UI needs a check that it re-attaches by id.
- ⛔ Real-device pass on the key bar and the Windows resume fix.

### Phase B2 — Newly requested (in progress)

- 🟡 **Push notifications** when an agent is waiting for input. Built: daemon heuristic (`attention.ts`: output burst → 6 s silence, user not typing, non-shell tools only), `PushRegistry` (`~/.pilot/push-tokens.json`, sends via Expo's push service, prunes dead tokens), `POST /api/push/register|unregister`, app registration on launch + Settings toggle. **Still needed to work on a real phone:** an EAS project id in `app.json` (`extra.eas.projectId`), FCM credentials (`google-services.json` / `eas credentials`), `pnpm install`, APK rebuild. Not yet done: tap-to-open the session, tuning the heuristic against real Claude Code/ollama output.
- ⛔ **Linux CLI / host app updates** — research install + self-update story; fix reported `mkdir` failure on Linux (not reproduced; need the error text).
- ⛔ **Windows: can't start a session from the phone** — daemon-side start verified working locally (smoke passes); investigate app/installer version mismatch.

### Phase C — CLI daemonization (headless)

- `pilot install` → LaunchAgent / systemd user unit / Windows Scheduled Task, so servers run the daemon at login. (Interactive desktops get this from Phase D instead.)
- Crash logs to `~/.pilot/log.jsonl`.

### Phase D — Desktop app (macOS + Windows; Linux best-effort)

Make `packages/desktop` a real, **self-contained** app so a non-technical user
never touches a terminal.

- **Today:** self-contained Electron app — forks the daemon, tray, run-at-login, tabbed UI, native-dep handling (`scripts/ensure-native-deps.cjs`, `build/after-pack.cjs`). A Windows installer (`Pilot Setup 0.1.0.exe`) builds.
- **To finish:** settings panel (port, name, **bind-to-Tailscale-IP by default**); folder-access GUI for the FS allowlist; tool toggles; verify macOS/Linux builds; **code-signing + notarization** and installers per OS (`.dmg`, MSI/`.exe`, AppImage/`.deb`).
- **Watch out for:** the `node-pty` ABI under Electron, and port-7117 conflicts with a manually-run daemon (detect, don't crash on `EADDRINUSE`).
- **Done =** on a clean machine with no Node/pnpm/repo, install the signed app, launch it, toggle run-at-login, open the QR, add an allowed folder, and pair + drive a session from the phone — Tailscale the only other thing installed.

### Later / bigger picture

- **iOS app** — dropped from scope for now (Android-only for the first release).
- **Tighter security** *(wanted — required for public release)* — network-security-config scoped to tailnet + LAN instead of blanket cleartext; an in-app "rotate token" button.
- **Transport fallback** *(wanted)* — if Tailscale-as-a-prerequisite ever blocks adoption, add a relay + WebRTC path. The REST/WS contract is transport-agnostic, so this is localized.

### Release readiness (public GitHub release)

Pilot will be published on GitHub when complete. Before that: finish Phases A and B; harden security (above); commit the large uncommitted working tree in logical chunks; signed/tagged release artifacts (APK + desktop installers) with checksums; README with install and pairing walkthrough, LICENSE, SECURITY.md; CI building both apps; a clean-machine acceptance run per §9.

## 8. Known constraints & gotchas

These bit us and are documented in [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md):

- **Default bind is `127.0.0.1`** — the phone can't reach loopback; run with `--bind 0.0.0.0` (the desktop app and the recommended commands already do). Making bind-to-Tailscale-IP the default is a Phase D item.
- **Android release builds block cleartext HTTP by default** — Pilot's build patches `usesCleartextTraffic=true` into the manifest (safe: the transport is already encrypted). This was the cause of a long "always offline" chase.
- **pnpm + `node-pty`** — the store drops the `+x` bit on the prebuilt `spawn-helper`; a `postinstall` restores it.
- **Expo + pnpm Android builds** need `node-linker=hoisted` plus post-prebuild patches (gradle-plugin resolution, splash color, cleartext) applied by `scripts/patch-android-prebuild.mjs`.
- **Use `start:dev`/`start`, not `dev`** for a long-running daemon — `tsx watch` restarts on workspace rebuilds.

## 9. What "great" looks like

In a coffee shop with Tailscale up (or on your home Wi-Fi, faster), you open
Pilot → tap your laptop → see your running sessions → resume the one where
Claude Code was mid-edit, or start a new one in `~/code/thing` → answer its
prompt → lock your phone, get home, reopen → the session is exactly where you
left it. Installing the daemon was a one-double-click app; you never opened a
terminal. That's the target.

## 10. Resume notes (last updated 2026-10-09)

**Where things stand.** `main` on GitHub (`5152a10` + later) contains: tool picker
(tool → folder → terminal, with install & set up and an ollama model prompt),
copy/paste (long-press line select + Copy/Paste keys), persistent sessions
(no idle reaping, cap 64), multi-attach (phone + desktop mirror one session),
push notifications (daemon heuristic + Expo push + Settings toggle),
`POST /api/fs/mkdir`, bundled xterm. Windows installer builds:
`pnpm --filter @pilot/desktop package:win` → `packages/desktop/dist/Pilot-0.1.0-x64.exe`.

**Nothing below has been verified on a real device** — first job next session is
installing the new APK + desktop build and walking the §9 flow.

**Setup to resume on a machine**
1. `pnpm install --config.confirmModulesPurge=false` (plain `pnpm install` asks
   an interactive question). If `@pilot/shared` can't be resolved, check
   `packages/*/node_modules/@pilot/shared` exists, then `pnpm --filter @pilot/shared build`.
2. Gates: `pnpm --filter @pilot/shared test`, `pnpm --filter @pilot/cli test`,
   `pnpm --filter @pilot/app test`, `npx tsc --noEmit` in each package.
3. Daemon smoke: `pnpm --filter @pilot/cli smoke` ("AttachConsole failed" after PASS is node-pty cleanup noise;
   `sessions-smoke` uses bash syntax and fails on Windows PowerShell — test bug).
4. Android APK: `pnpm --filter @pilot/app build:android:local:release`
   (needs JDK 17+/Android SDK; output `packages/app/android/app/build/outputs/apk/release/app-release.apk`).
5. Git on this PC has no identity set; commits used
   `-c user.name="jordan soper" -c user.email=jordansoper29@gmail.com`.

**Open items, in priority order**
1. **Push notifications need external setup:** an EAS project id in
   `packages/app/app.json` (`extra.eas.projectId`, currently empty), and Firebase/FCM
   credentials for `com.pilot.app` (`google-services.json` or `eas credentials`).
   Then tune the "agent is waiting" heuristic (`packages/cli/src/attention.ts`:
   6 s quiet, 120 B burst, 20 s typing grace) against real Claude Code / ollama output.
   Tap-to-open-session is not built.
2. **Windows: can't start a session from the phone** — not reproduced; daemon
   starts sessions fine locally. Suspect stale installed host/APK. Get the exact
   phone-side error after reinstalling both.
3. **Linux host:** the upstream `main` lacked `/api/fs/mkdir` (now restored) —
   re-run `install.sh` on the Linux box and retest "+ New folder". Research
   Linux CLI update story (self-update vs re-run install.sh).
4. **Host apps for macOS/Linux** weren't rebuilt (need those OSes or CI).
5. **Desktop UI:** confirm it re-attaches to a live session by id (multi-attach).
6. Phase B leftovers: IME/keyboard-height, font size/pinch, real-device key-bar pass.
7. Release readiness (§7): signing/notarization, LICENSE, SECURITY.md, CI, README
   walkthrough, tighter network-security-config, in-app rotate-token, relay/WebRTC fallback.
8. `get-site` (Cloudflare Worker serving install.sh) arrived from the other
   machine; not reviewed here.

**Gotchas learned**
- Two machines have been committing to this repo (a Mac and this Windows PC);
  `git pull` before starting — last divergence cost a 15-file merge.
- Launcher ids are `claude-code`, `codex`, `opencode`, `freebuff`, `ollama`, `bash` (binary for claude-code is `claude`, for opencode it's `opencode`).
- Sessions die if the daemon stops; "live until closed" holds only while the host app/daemon runs.
