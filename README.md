# Cometa

**English** | [Português](README.pt-BR.md)

A desktop API client made with **Tauri 2 + Rust**, built from the code of
**Insomnia 10.3.0** (December 2024, Apache 2.0 license). The interface is Insomnia's, with its own name,
logo and theme. Electron is gone: networking, files, mock servers and updates run in Rust, while the
interface, the database, templates, scripts and plugins are still JavaScript, in the system's web view.

Everything is saved on your computer. There is no account, login or cloud.

> **No Electron and no bundled Chromium.** The window uses the WebKit that Linux already has. The interface
> takes about 230 MB when it opens and 360 MB right after going through 40 requests, then goes back to about
> 240 MB when left idle (PSS plus swap, on Ubuntu 24.04, in a collection with 635 requests).

The interface is in English. The parts added by Cometa (the Claude panel, confirmations and updates)
appear in Portuguese when the system is in Portuguese.

## What works

| Area | Status |
| --- | --- |
| HTTP requests (REST) | Own engine in Rust (reqwest): redirects, cookies, proxy, HTTP/1.1 and HTTP/2, gzip/deflate/brotli, curl-style timeline |
| Authentication | Basic, Digest, NTLM, Bearer, API Key, AWS IAM, Hawk, ASAP, Netrc and OAuth 1.0/2.0 (including authorization code with PKCE in its own window) |
| Certificates | Client certificates (PEM/PFX) and custom CA, option to skip SSL validation |
| GraphQL | Queries, variables and schema introspection |
| WebSocket | In Rust (tokio-tungstenite) |
| Server-Sent Events | In Rust, with a real-time event list |
| gRPC | In Rust (tonic): unary, server streaming, client streaming, bidirectional, server reflection and Buf reflection |
| Scripts | Pre-request and after-response (`insomnia.*`), tests and Collection Runner |
| MCP | Claude Code in the terminal does everything the app does (requests of every type, environments, Git, tests, mocks, import and export, plugins, preferences), with Undo |
| Collections, environments, API design (OpenAPI), template tags | As in Insomnia |
| Import/export | Insomnia, Postman (including .zip dumps), OpenAPI/Swagger, HAR, cURL, WSDL |
| Mock servers | Built-in mock server at `http://127.0.0.1:4010` (compatible with mockbin), with call history |
| Git Sync | Clone, commit, push, pull, branches and history (URL + user + token) |
| Plugins | Installation from npm (Preferences → Plugins) and loading of local plugins |
| Themes | All of Insomnia's, plus the light and dark Cometa themes |

### Differences from Insomnia

- No account and no cloud: there is no login, Cloud Sync or collaboration. Kong's AI is gone; in its place
  is the MCP described below, which is optional.
  The "Personal" organization and the "Local" badge replace the account.
- "Cloud" mocks run on the server built into Cometa itself.
- Git Sync uses the **Git** tab (repository URL, user and access token). Insomnia's GitHub/GitLab login
  buttons depended on Kong's OAuth apps and were removed; for GitHub
  or GitLab, use a personal access token.
- Plugins run inside the app window. Plugins that depend on native Node modules don't work.
- The HTML preview of a response does not run scripts or load external style sheets, and PDFs open in the
  system's PDF reader.

## Using it from the terminal (MCP)

While it is open, Cometa handles requests from [Claude Code](https://claude.com/claude-code) in the terminal. Register it once:

```bash
claude mcp add --scope user cometa -- cometa mcp
```

With the AppImage, replace `cometa` with the path to the file; the **Claude** button at the top shows the
ready-made command. Then just ask: "read this backend's routes and create the missing ones in Cometa".

- When the app is closed, the tools say that it needs to be opened.
- It covers the whole app: projects, collections, HTTP, GraphQL, WebSocket, SSE and gRPC requests (including from
  several cURLs at once), environments, scripts, the Runner, saved responses, code generation, OpenAPI documents, test
  suites, mock servers, cookies, certificates, Git Sync, import and export, plugins and preferences.
- **Waits for your confirmation in the Cometa window:** deleting, saving scripts and tests, sending, connecting,
  running folders, exporting, pushing to Git, plugins, and preferences that affect security. It shows the address
  with the variables resolved and the files that go along; a pre-request script can still change it.
- **You type Git tokens and certificate passphrases in the app window**, never in the conversation.
- The **Claude** button shows what was done, with **Undo** for the whole request. The history
  disappears when the app closes. Git, sent requests and deleted responses are not undone.
- Claude receives names, URLs, variables and, when it asks for them, request details and responses, both from
  its sends and saved ones. Tokens, passwords and cookies are first replaced by `‹hidden›`, based on
  the field name or the format of the value; a secret in a field with an ordinary name may get through. It sees
  whatever you type in the terminal, including a cURL with a token.
- Communication goes through a local socket (`$XDG_RUNTIME_DIR/cometa.sock`) that only your user
  can access. It doesn't open a network port.

The tool names and their replies to Claude are always in English. The code is in `src-tauri/src/mcp.rs` and
`packages/insomnia/src/mcp/`; the tools are described in `tools.json`.

## Running

Requirements:

- [Node.js](https://nodejs.org) 20 or newer
- Stable [Rust](https://rustup.rs)
- Tauri's system dependencies: <https://v2.tauri.app/start/prerequisites/>
  (on Windows: WebView2 and the Visual Studio Build Tools; on Linux: webkit2gtk 4.1 and related packages)

```bash
npm install          # .npmrc already turns off install scripts (Electron and libcurl are not used)
npm run dev          # opens Cometa in development mode
npm run build        # builds the installers in src-tauri/target/release/bundle/
```

### Versions and automatic updates

Each push to `main` runs the `.github/workflows/ci.yml` workflow, which tests, builds, signs and
publishes a new version for Linux (`.AppImage` and `.deb`) in
[Releases](https://github.com/Ferrugem-de-Minas/cometa/releases). Documentation-only changes don't
produce a version.

The installed app checks for a new version when it opens and every 5 minutes, downloads it in the background
and asks before restarting. Prefer the **AppImage**: it updates without asking for a password. The `.deb` asks
for the computer's password on each update.

The version number is the `<major>.<minor>` from `tauri.conf.json` plus the workflow run number.

The data is stored in the app's folder (`%APPDATA%\app.cometa.desktop` on Windows,
`~/Library/Application Support/app.cometa.desktop` on macOS, `~/.local/share/app.cometa.desktop`
on Linux). The database format is the same as Insomnia's (`insomnia.*.db`), and a backup is made in
`backups/<version>` the first time each version is opened. The 10 most recent ones are kept.

## How the code is organized

```
packages/insomnia/        Insomnia 10.3 interface (React), with Cometa's changes
  src/tauri/              bridge between the interface and Rust (replaces Electron's main process)
    shims/                replacements for electron, fs, os, path, process...
    bridge/               window.main, dialogs, files, context menu, plugins, backup
    network/              interface side of HTTP, WebSocket, SSE and gRPC
  vite.tauri.config.ts    interface build for Tauri
packages/insomnia-sdk/    script SDK (insomnia.*), from Insomnia
packages/insomnia-testing/ unit tests (mocha), from Insomnia
src-tauri/                Tauri app in Rust
  src/http.rs             HTTP engine (auth, cookies, redirects, timeline)
  src/ws.rs, sse.rs       WebSocket and Server-Sent Events
  src/grpc.rs             gRPC and reflection
  src/mock.rs             built-in mock server
  src/githttp.rs          HTTP transport for Git Sync
  src/plugins.rs          plugin installation from npm
  src/fs.rs, oauth.rs     files, OAuth window, NTLM, Postman dump
```

## License and credits

Cometa is based on [Insomnia](https://github.com/Kong/insomnia), © Kong Inc., distributed under the
[Apache License 2.0](LICENSE). This project keeps that license. The list of changes made to the
original code is in [NOTICE](NOTICE).

"Insomnia" and "Kong" are trademarks of Kong Inc. Cometa is not affiliated with or endorsed by Kong.
