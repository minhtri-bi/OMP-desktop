# ADR: Windows Packaging, Electron Fuses Hardening & Strict Shell CSP

- **Status:** Accepted (Stage 6 / Slice 6B)
- **Target Platform:** Windows x64 (`win-unpacked`, NSIS Setup, Portable `.exe`)
- **Electron Baseline:** `electron@45.4.1`, `@electron/fuses@2.1.3`
- **Related ADRs:**
  - [`docs/decisions/browser-host.md`](browser-host.md)
  - [`docs/decisions/omp-runtime.md`](omp-runtime.md)

## 1. Decision: Locked Electron Fuse v1 Policy

Every packaged Windows binary (`OMP Desktop.exe`) MUST have the following Electron Fuse v1 flags applied during packaging (`afterPack`) and audited before acceptance (`scripts/check-fuses.mjs --binary <exe>`):

| Electron Fuse (`FuseV1Options`) | Required Value | Security Rationale |
| --- | --- | --- |
| `RunAsNode` | `false` | Prevents `ELECTRON_RUN_AS_NODE=1` from turning the signed/packaged Electron binary into a living-off-the-land Node.js interpreter. |
| `EnableCookieEncryption` | `true` | Encrypts Chromium cookies on disk using OS key storage. |
| `EnableNodeOptionsEnvironmentVariable` | `false` | Blocks `NODE_OPTIONS` preload/inspector injection into the Main process. |
| `EnableNodeCliInspectArguments` | `false` | Blocks `--inspect` / `--inspect-brk` debugger attachment on packaged binaries. |
| `EnableEmbeddedAsarIntegrityValidation` | `true` | Validates the `app.asar` header hash embedded in the Windows executable resource. |
| `OnlyLoadAppFromAsar` | `true` | Forces Electron to load application code strictly from `resources/app.asar`, rejecting loose `resources/app/` shadowing. |
| `GrantFileProtocolExtraPrivileges` | `false` | Prevents `file://` pages from receiving elevated privileged capabilities; the desktop shell is served over the dedicated privileged `omp-shell://app/` custom protocol on `session.defaultSession` instead of `file://`. |

## 2. Decision: Native Addon Unpacking (`koffi`)

`koffi` (`Win32JobObject` kernel32 bindings) ships a native `.node` binary (`koffi.node`) that Windows `LoadLibrary` cannot map directly from inside an `.asar` archive.

- `electron-builder` keeps `asar: true` and unpacks **only** native bindings via `asarUnpack: ["node_modules/koffi/**/*", "**/*.node"]`.
- `OnlyLoadAppFromAsar: true` remains enabled; Electron's app entry point loads strictly from `app.asar` while native `.node` libraries resolve from `app.asar.unpacked`.

## 3. Decision: Strict Shell Content Security Policy (`ARCH-06`)

The desktop shell renderer (`src/renderer/index.html`) is served exclusively over `omp-shell://app/` on `session.defaultSession` (keeping `GrantFileProtocolExtraPrivileges: false` locked while allowing ES modules and `pdf.worker.min.mjs` inside `app.asar`) and enforces a strict CSP both in `<meta http-equiv="Content-Security-Policy">` and via Main-process `installShellProtocolAndCsp` (`src/main/shell-security.ts`, scoped exclusively to the default shell session so isolated guest `WebContentsView` sessions remain unaffected and blocked from `omp-shell://`):

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; connect-src 'self';
```

- The HTTP response header additionally appends `frame-ancestors 'none';`.
- `'unsafe-inline'` is restricted exclusively to `style-src` (required by CodeMirror 6 runtime style injection); `script-src` strictly forbids `'unsafe-inline'`, `'unsafe-eval'`, and remote `http:`/`https:` origins.
- [`scripts/check-arch.mjs`](../../scripts/check-arch.mjs) enforces these invariants automatically under `[ARCH-06]`.

## 4. Decision: Unsigned Local RC Policy vs Gated Signing & Release Publishing

- Stage 6 builds **unsigned local Release Candidate (`1.0.0-rc.1`)** Windows x64 installers (NSIS Setup + Portable `.exe`) with `CSC_IDENTITY_AUTO_DISCOVERY=false` and `--publish never`.
- Authenticode code signing (`WIN_CSC_LINK` / EV certificate) and GitHub Release publishing remain explicitly gated and require separate owner authorization and credentials.
