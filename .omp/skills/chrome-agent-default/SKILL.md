---
name: chrome-agent-default
description: Default browser path for this Windows 11 box. Use chrome-agent (bash CLI) for web navigation, inspection, scraping, forms, screenshots and downloads. It drives the user's installed ungoogled-chromium headlessly. The built-in browser tool is only a last resort.
---

# chrome-agent — first-choice browser path (Windows 11)

For any web task on this box, drive `chrome-agent` via `bash` before reaching for the built-in
`browser` device. Full command reference and verdict table: read `skill://chrome-agent`.

## Machine layout (verified 2026-11-08)

- CLI: `%USERPROFILE%\.chrome-agent\chrome-agent.exe` (v0.16.0, sha256-checked from the
  sderosiaux/chrome-agent GitHub release). The dir is on the USER PATH — new processes pick it
  up; a harness shell started before it was added does NOT see it (see Invocation).
- Browser: **ungoogled-chromium 156.0.8078.47**, installed at
  `%LOCALAPPDATA%\Chromium\Application\chrome.exe`. chrome-agent's `find_chromium`
  has no env override, so it is reached through its managed-path candidate: a directory JUNCTION
  `%USERPROFILE%\.chrome-agent\chromium\chrome-win64` → `%LOCALAPPDATA%\Chromium\Application`.
  If that junction ever disappears, recreate it (env vars must be `$env:`-expanded, not `%…%`):
  `powershell -NoProfile -Command "New-Item -ItemType Junction -Path ($env:USERPROFILE + '\.chrome-agent\chromium\chrome-win64') -Target ($env:LOCALAPPDATA + '\Chromium\Application')"`.
  (`mklink /J` via `cmd //c` does NOT work from this bash — `//c` opens an interactive cmd.)
- NEVER probe the browser with `chrome.exe --version` on Windows — it launches a real browser
  window instead of printing a version (the version is the folder name under `Application\`).
- No `--no-sandbox` / `--disable-dev-shm-usage` here — those were Linux-container conventions;
  this is a normal desktop Windows session. Headless is chrome-agent's default; `--headed` opts
  into a visible window.

## Invocation (Windows harness quirk — matters)

The bash-tool wrapper resolves the leading command name against its own startup PATH, so a bare
`chrome-agent …` or a leading absolute `…\chrome-agent.exe …` can fail with
`command not found` even though bash itself runs it fine. Wrap every call:

```bash
bash -c 'export PATH="$PATH:$HOME/.chrome-agent"; chrome-agent --browser dev goto https://example.com'
```

Multi-line scripts work as one `bash -c '…'` argument. Inside it, plain `chrome-agent` resolves.

## Core loop

```bash
bash -c 'export PATH="$PATH:$HOME/.chrome-agent"
chrome-agent --browser dev goto <url> --inspect
chrome-agent --browser dev fill --uid nN "text"
chrome-agent --browser dev click nN
chrome-agent --browser dev assert url --equals "<url>"'
```

Rules that matter (full set in `skill://chrome-agent`):
- `ok:true` means the command ran, not that the page complied. Branch on `next`; read `verdict`,
  `value.actual`, `delivery`.
- Prove the end state with `assert` (exit 0) before reporting success; exit 2 = the page is not
  in the claimed state. 0.16.0 syntax: `assert text --contains "…"`, `assert url
  --equals|--matches`, `assert value --uid … --equals`, `assert exists/state`.
- Re-`inspect` after `navigated` or any SPA route change — uids are reassigned.
- Never repeat an action on `unknown` (the first one may have landed).
- `screenshot --filename x.png` writes under `%USERPROFILE%\.chrome-agent\tmp\` (the path it
  used is echoed) — read the reported path, not the bare name.
- HTTPS probes: some sites fail Windows schannel revocation checks from this box
  (`CRYPT_E_REVOCATION_OFFLINE` with curl → use `--ssl-no-revoke`); Chrome is unaffected.
- example.com renders a LOCALE MIRROR (Russian text on this box) — assert against strings the
  page really shows (`assert text` quotes the actual text back), not against the English copy.

## First launch of a named browser HANGS its command (verified 2026-11-08)

The chrome-agent call that LAUNCHES a browser name starts Chrome, navigates successfully, then
never prints/exits (the CLI waits on the child) — it looks like a hang but the browser is fine.
So: run the first `goto` for a new `--browser` name as a background bash job (`async: true` or
plain background; it is killed when its deadline comes) and wait until the NEXT call succeeds —
`chrome-agent status` showing the browser, or an `eval "1+1"` round trip. Every command against
the running browser returns in <0.5 s. Never put the cold launch mid-chain expecting output from
it. (`Daemon is not supported on this platform`; the daemon does not change this.)

## Iterating against a local dev server (repeat test rounds)

Reuse ONE named browser for the whole test session:

- **One browser per session** (e.g. `--browser dev`): the profile
  (`%USERPROFILE%\.chrome-agent\browsers\dev`) persists across separate `bash -c` invocations —
  log in once, set localStorage once. Parallel/subagent work: unique `--browser <name>` each;
  sharing `default` corrupts sessions.
- **Prefer one `pipe` call per probe-batch** (persistent CDP, stable uids):
  `printf '{"cmd":"goto","url":"…"}\n{"cmd":"eval","expression":"…"}\n' | chrome-agent --json --browser dev pipe`
  inside the `bash -c` wrapper.
- **After a server restart/rebuild, re-navigate with `goto`**, not a soft reload; stale document
  persists → one-off `?v=<timestamp>` query param.
- **`CDP error -32000: Inspected target navigated or closed`** after a reload-in-eval is
  expected and harmless — re-issue the next command.
- **Reset state in place**: `eval` `localStorage.clear()` + a fresh goto; a fresh `--browser`
  name only for a pristine first run.

## Cleanup (Windows quirk)

`close --purge` cannot signal the browser pid from this environment (reports "could not be
signalled … profile NOT purged"). Kill the automation browsers by their launch path instead —
this spares the user's own Chromium windows (they run from `AppData\Local\Chromium`, ours from
the junction):

```powershell
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.ExecutablePath -like '*\.chrome-agent\*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Then delete the profile dir `%USERPROFILE%\.chrome-agent\browsers\<name>`. Dead browsers stay
listed by `status` — records live in `%USERPROFILE%\.chrome-agent\sessions.json`; drop the dead
entries (`node -e` filter or delete the file once all automation browsers are stopped).

## Fallback to the built-in browser device (last resort only)

chrome-agent is self-sufficient for normal web work. Reach for the built-in `browser` device
only when chrome-agent genuinely cannot: raw driver APIs beyond `eval` (request interception,
custom waits), or when the junction to the user's Chromium is gone and re-creating it failed.
