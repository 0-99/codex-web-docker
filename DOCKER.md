# Docker image

The default image remains a CLI-free web frontend. It never installs or starts
the Codex CLI. It starts only the browser frontend and its Electron-to-browser
bridge, then connects that bridge to an independently managed `codex
app-server`. An additional [all-in-one image](#all-in-one-image) includes the CLI.

The app-server does not have to run in Docker. It can run in another container,
natively on the Docker host, or on another reachable system. Compatibility
depends on the transport endpoint, not on how the app-server is deployed.

Published platforms:

- `linux/amd64`
- `linux/arm64`
- `linux/ppc64le`
- `linux/s390x`
- `linux/arm/v7`

## Connection to the app-server

Set `CODEX_APP_SERVER_URL` to one of these endpoints:

- `ws://codex-app-server:4500` for a WebSocket listener on a private Docker
  network;
- `wss://codex-app-server.example:4500` for a TLS WebSocket listener; or
- `unix:///run/codex/app-server.sock` for a shared Unix socket.

The example below uses a shared Unix socket. Recent CLI versions reject an
unauthenticated non-loopback WebSocket listener (such as `ws://0.0.0.0:4500`).
The bridge does not currently configure the CLI's `--ws-auth` credentials; use
the Unix-socket setup for the companion image rather than an unprotected TCP
listener. Compatible WebSocket endpoints and authenticating relays remain usable.

Keep the app-server endpoint private. When using a Unix socket, the frontend and
app-server must use matching numeric UIDs so the frontend can connect to the
CLI's owner-only socket. The example initializes both dedicated socket volumes
with mode 0700 for UID 1000; account state remains in a separate app-server home volume.

For a Unix socket, mount the same directory or named volume in both containers,
start the server with an absolute socket path, and configure the web container:

```yaml
environment:
  CODEX_APP_SERVER_URL: unix:///run/codex/app-server.sock
volumes:
  - codex-app-server-socket:/run/codex
  - codex-daemon-socket:/tmp/codex-daemon-1000
```

Current CLI releases create the physical socket under `/tmp/codex-daemon-<UID>`
and leave an absolute symlink at the `--listen` path. Both containers must
mount that protected directory at the same absolute path in addition to
`/run/codex`. Sharing only the alias produces a dangling link. The alias parent
must also prevent group/other writes: use mode 0700, replacing the older 0770.
Custom numeric UIDs must also change the daemon mount path and volume owner.
For existing deployments, follow the [current CLI migration](#migrating-an-existing-stack-to-the-shared-socket-layout)
before changing the image tag.

### Local Work

Desktop decides when to enable Local Work for the authenticated account.
To prevent registration and startup, set `CODEX_WEB_LOCAL_WORK=0` on Web
(or the all-in-one service) and recreate that service. Leaving it unset or
setting it to `1` preserves Desktop's authorization checks and feature gates.

The image sets `CODEX_TPP_LOCAL_EXECUTOR_CLI_PATH` to a dedicated helper.
It uses a separate connection to the configured app-server to start
`/usr/local/bin/codex exec-server` in `/workspace` with the CLI account.
This requires the experimental `process/spawn` API, a ChatGPT login and
outbound access to the production environment registry. The examples use
these CLI paths. Custom external servers must provide the same paths or
configure their own executor helper. Web-local app tool sockets and paths
are not forwarded across containers.

The executor process starts outside the Codex sandbox with the app-server
user's permissions. The helper accepts only Desktop's expected Linux flags
and production registry. Keep the app-server private. Desktop manages
restarts, and closing the dedicated connection terminates its child.

### Mobile Connect pairing

Open **Settings → Connections → Control this PC** in the web UI. The fork
offers **Generate pairing code** beside the native **Add** button. It also
appears when the bundled Desktop dialog cannot check security requirements.
Clicking it asks the existing
app-server to enable ephemeral remote control and create a short-lived manual
code; enter the code in ChatGPT Connect on the phone. No second app-server or
startup `--remote-control` option is needed. Existing paired connections
continue to appear in the Desktop connection list.

This fallback is available with `unix:///` app-server endpoints. The pairing
request is same-origin only, and the code is returned solely to the requesting
web page. Protect the web UI with your usual proxy authentication because its
users can already operate the connected Codex session.

## Startup, reconnect and thread recovery

The web backend starts even while the external app-server is unavailable. Its
startup panel shows actual connection states, retry countdowns and thread
recovery, without a percentage estimate. The same panel returns after a
connection loss and disappears when the connection and interface are ready.
The status endpoint is `<base-path>__backend/status`; live updates use
`<base-path>__backend/status/events` (SSE). Reverse proxies should forward SSE
without buffering. The UI remains available while the app-server is down.

The first connection attempt is immediate. After a failure, the default waits
are **10 s, 10 s, 20 s, 30 s, then 30 s repeatedly**, without an attempt limit.
Waits begin after a failed attempt; connection/initialization timeouts are in
addition to these delays. The sequence resets after successful recovery.

| Variable                                    | Default                       | Purpose                                                                             |
| ------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| `CODEX_APP_SERVER_MAX_PAYLOAD`              | `104857600`                   | Maximum WebSocket message size in bytes                                             |
| `CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS`     | `10000`                       | Timeout per connection, initialization, startup policy read or logout              |
| `CODEX_APP_SERVER_RETRY_DELAYS_MS`          | `10000,10000,20000,30000`     | Comma-separated retry waits in milliseconds; repeat the last value                  |
| `CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS`       | `0`                           | Retries after the first attempt; `0` means unlimited                                |
| `CODEX_APP_SERVER_RESUME_TIMEOUT_MS`        | `30000`                       | Timeout for each thread restoration                                                 |
| `CODEX_APP_SERVER_RECONNECT_FAILURE_ACTION` | `terminate-parent` in Docker  | On finite retry exhaustion: `terminate-parent` or `exit` (only the proxy)           |
| `CODEX_WEB_UPLOAD_RETENTION_DAYS` | Unset (unlimited) | Optional positive whole days since last modification. Set to 0 to disable cleanup. |
| `CODEX_WEB_UPLOAD_DIR` | `/workspace` in Docker | Existing absolute parent of `.codex-web-internal/.uploads`. Mount at the same path in the CLI for local file references. |
| `CODEX_WEB_USER_DATA_DIR`                   | `/home/node/.codex` in Docker | Writable Electron user-data directory for web settings, state and artifact sessions |
| `CODEX_WEB_DISABLE_INTERNAL_APP_MCP`        | `1` in Docker                 | Disables the desktop-only `codex_app` MCP integration for an external app-server    |
| `CODEX_WEB_ALLOW_VERIFIED_LEGACY_ROUTING` | unset (disabled) | Set to exactly `1` to permit authenticated verification when `workspaceRouting` is absent; policy checks remain mandatory |
| `CODEX_WEB_LOCAL_WORK`                      | `1`                           | Set to `0` to disable Desktop Local Work registration and execution                 |
| `CODEX_WEB_ELECTRON_DEBUG`                  | unset                         | Set to `1` for verbose Electron-stub calls                                          |

The legacy routing opt-in belongs on the **Web container**, not the CLI. It is
independent of CLI version and does not override native routing objects, explicit
`null`, account mismatches or managed backend/residency/network/FedRAMP policies.
See [verified legacy routing](docs/verified-legacy-routing.md) for the proof
requirements and tests. A separately approved live test is a one-time initial
acceptance; subsequent releases use automated checks rather than recurring
manual live tests. No production configuration is changed automatically.

For example, `CODEX_APP_SERVER_RETRY_DELAYS_MS=5000,15000` and
`CODEX_APP_SERVER_RETRY_MAX_ATTEMPTS=8` make one initial attempt and at most eight
retries, waiting 5 seconds before the first retry and 15 seconds thereafter.
The proxy still enforces a timeout on each attempt. During startup the Web
proxy owns the retry schedule while Desktop waits for the server policy.
The countdown remains visible even when the schedule exceeds 30 seconds.
If retries run out during startup or after a chat disconnect, `exit` stops
only the proxy and leaves the Web backend running. With `terminate-parent`
the Web backend exits with code 143 so Docker can apply its restart policy.
The backend receives the exhaustion report directly, even when Desktop runs
the relay inside a utility process. Native CLI timeouts are unchanged.

Initialization and the first policy read share the connection retry budget
for timeouts, disconnects and transient server errors. Malformed or unmatched
RPC replies, oversized frames and permanent policy rejections stop startup
with a visible error. Correct the cause and restart the
Web backend. A permanent rejection does not trigger a container restart loop.

A policy with `requirements.application.network.enabled` set to `true`
requires an Electron restart with restricted Node.js permissions. Codex Web
cannot enforce these permissions. It stops before opening chat and displays
a network policy error. Retrying or restarting the container cannot resolve
this restriction. Contact your administrator for a supported client.

If your organization requires configuration server sign-in, open the Web UI
and select **Sign in to configuration server**. Complete the provider flow in
the new tab within Desktop's five-minute window. The sign-in URL is available
only during that challenge and is excluded from status history. Login, cancel
and logout are never automatically replayed. A failed or repeated challenge
requires restarting the Web backend.
Upstream also reloads browser tabs after a lost browser-to-backend IPC
connection; external app-server recovery is handled separately by the proxy.

After reconnect, the proxy sends `initialize` and `initialized`, then restores
threads previously started, resumed or forked through it using `thread/resume`.
Queued requests are released only after this restoration phase. It retains
session configuration, uses stored history by thread ID, and removes threads
that have been unsubscribed, archived or deleted. It does not replay creation
payloads or create replacement threads when stored history is missing.

Requests already sent when a connection is lost receive an explicit error:
their outcome can be unknown and repeating them could duplicate work. Running
turns are not restarted automatically. Unsent requests wait in a bounded queue
(up to 1,000 messages). A thread that cannot be restored returns a specific
error on subsequent requests; other threads remain usable. Explicitly resuming
the affected thread can clear that error. The app-server must retain its own
Codex home/history for restoration after a process restart; ephemeral threads
may be lost permanently.

### Deprecated reconnect settings

Existing deployments explicitly setting any of the following variables retain
the previous finite two-phase strategy and receive a deprecation warning:

| Deprecated variable                                   | Legacy default |
| ----------------------------------------------------- | -------------- |
| `CODEX_APP_SERVER_RECONNECT_ATTEMPTS`                 | `5`            |
| `CODEX_APP_SERVER_RECONNECT_DELAY_MS`                 | `30000`        |
| `CODEX_APP_SERVER_RECONNECT_BACKOFF_ATTEMPTS`         | `10`           |
| `CODEX_APP_SERVER_RECONNECT_BACKOFF_INITIAL_DELAY_MS` | `300000`       |
| `CODEX_APP_SERVER_RECONNECT_BACKOFF_INCREMENT_MS`     | `300000`       |

This means five retries every 30 seconds, followed by ten retries with waits of
5, 10, through 50 minutes. A phase's attempt count of `0` disables that phase.
Setting either new `RETRY_*` variable takes precedence over all deprecated
schedule variables. `RECONNECT_FAILURE_ACTION` remains supported and does not
select the legacy strategy on its own. Remove legacy schedule variables when
switching to the new defaults; the updated Compose example uses the new names.

Connection failures, scheduled attempts, successful reconnections and thread
restore failures remain in the container log. Routine Electron-stub tracing is
silent unless debug logging is enabled. Browser/system locale detection,
including initial window creation, is scoped to each browser connection.
Upstream's saved `localeOverride` still takes precedence; `en-US` is only the
final fallback. The build enables the bundled translations when Statsig is
unreachable, so a selected non-English locale also applies to the Desktop UI.
The connection panel currently has German and English text selected from the
browser language.

## Upgrading the web image

The bundled Desktop is `26.1209.22210`. Updating this image replaces the web
interface and bridge; it does not update the independently managed app-server.
The Web image uses the external CLI for startup policy and authentication as
well as chats. The proxy opens a separate connection for Desktop's startup
helper. It reads the server version and configuration requirements from the
same endpoint as the chat relay. Check the companion CLI version against
`dependency-pins.json` before upgrading.

Keep the current endpoint, base path, networks and persistent volumes. Back up
web-side state before testing the newer Desktop, and retain the previous image
tag for rollback. CI automatically checks new and resumed chats, app-server
restart recovery, the actual mobile composer and the pairing-code path before
image publication. The pairing action is available beside **Add** or **Set up** in the
local connection screen; its RPC still requires a Unix app-server endpoint.

These integration checks run without internet access, using real CLI processes
and fixed local model responses. Cloud pairing replies are simulated; signing
a physical phone into ChatGPT is not part of the automated release checks.

The web build revision now appears under the profile menu's **Help** submenu.

## Persistence and fresh volumes

The Compose example mounts a named volume at `/home/node/.codex` for web-side
settings and local state. The image creates this directory with UID/GID
`1000:1000` before switching to `USER node`. Docker copies the directory's
ownership into a fresh, empty named volume, so it is writable on first startup
without a root entrypoint or a manual `chown`. The Electron compatibility layer
uses this path for `userData`, so artifact sessions and state files are no
longer written below the read-only application directory `/opt/codex-web`.

```yaml
volumes:
  - codex-web-home:/home/node/.codex
```

Persist the external app-server's Codex home separately as well: that is where
its authentication and thread history live. Match its container's home path
and user according to that image. Do not substitute the web-side volume for
app-server history or share the same database directory between processes.

## Desktop-only app MCP

The upstream desktop bundle tries to attach its internal `codex_app` MCP server
whenever it believes it launched a local CLI. Here the apparent local CLI is
only a relay to an external app-server. The image therefore sets
`CODEX_WEB_DISABLE_INTERNAL_APP_MCP=1`. It prevents an upstream configuration
compatibility error (`invalid transport in mcp_servers.codex_app`) from blocking
new and resumed chats. The desktop-only tools provided by that MCP server are
not available through the web wrapper.

The relay also removes a `mcp_servers.codex_app` override from thread requests
before they reach an external app-server. This covers overrides supplied by the
Desktop UI or a restored web thread without changing the CLI's persisted
`config.toml` or other MCP servers. The relay reports when it removes one.

Set the variable to `0` only when the external app-server is confirmed to
support the matching upstream desktop bundle's internal MCP configuration.
Existing bind mounts and volumes with `volume-nocopy` keep their existing host
ownership; image initialization does not change arbitrary host directories.

## Visible web build revision

Open the profile menu's Help submenu to see **Web build**. It shows the Git commit
used to build the running `codex-web` image. This identifies the web frontend
itself, independently of the bundled Desktop version and the external Codex
app-server version.

## Separate codex-cli container sandbox

The tested configuration for the separate CLI container is:

```yaml
security_opt:
  - seccomp=unconfined
  - systempaths=unconfined
```

In the tested deployment, neither `SYS_ADMIN` nor `apparmor=unconfined`
was required. Apply these options to the **codex-cli/app-server service**;
the web frontend requires neither option. The optional
[`examples/app-server-security.compose.yml`](examples/app-server-security.compose.yml)
overlay shows this configuration. The CLI image, authentication and workspace
mounts remain part of the separately managed app-server deployment.

## Hosting below a URL path

By default, the web application is served at `/`. Set `CODEX_WEB_BASE_PATH` to
host it below an arbitrary URL path without assigning a dedicated domain:

```yaml
environment:
  CODEX_WEB_BASE_PATH: /my/example/subdir/
```

The example is then available at
`https://example.org/my/example/subdir/`. The setting applies to the complete
application, including static assets, browser navigation, uploads, the PWA
manifest, and the IPC WebSocket.

The value must be an absolute URL path. A missing trailing slash is normalized
automatically, and `/` remains the default. Configure the reverse proxy to
forward the prefix unchanged to `codex-web:8214`; do not strip or rewrite it.
WebSocket upgrades must remain enabled. Direct access through the example's
local port uses the same path, for example
`http://127.0.0.1:8214/my/example/subdir/`.

The manifest link uses `crossorigin="use-credentials"`. This is harmless on an
unprotected installation and lets a reverse proxy protected by Authelia or any
other cookie-based authentication gateway authorize the manifest request.

## Docker Compose

The [example](examples/docker-compose.yml) starts both `codex-cli` and
`codex-web`, with Compose-managed networks and volumes. No existing network,
volume, reverse proxy or MCP credentials are required. If you already run the
older stack, read the [migration steps](#migrating-an-existing-stack-to-the-shared-socket-layout)
before deploying this example. Use the example from your Web release for the
stable image. If you use the example from `main`, set `CODEX_WEB_VERSION=edge`
in the Compose project's `.env` to use the Web build tested with its CLI pin.


```sh
docker compose -f examples/docker-compose.yml up -d
docker compose -f examples/docker-compose.yml exec codex-cli codex-bootstrap device-auth
docker compose -f examples/docker-compose.yml exec codex-cli codex-bootstrap status
docker compose -f examples/docker-compose.yml exec codex-cli codex
```

Complete device authorization, then trust `/workspace` in the interactive CLI.
Open `http://127.0.0.1:8214/`. The CLI remains available through `compose exec`.
The frontend starts without waiting for CLI health and reconnects automatically.
The socket healthcheck verifies listener presence, not account authorization.

Both containers mount the same workspace at `/workspace` and
`/home/node/Documents/Codex`, including projectless Desktop conversations.
Account/configuration data and web state use separate persistent home volumes.
The two socket volumes are small tmpfs mounts with UID/GID 1000 and mode 0700; they hold no
persistent account data and need no initialization container. Docker creates
project-scoped resource names. Existing installation-specific volumes are not
automatically reused: explicitly map their names in your deployment override
if you want to retain existing data rather than start fresh.

**Persistent browser attachments.** Both Docker images default to
`CODEX_WEB_UPLOAD_DIR=/workspace`. Existing stacks that mount the same
persistent workspace at this path in both containers need only the updated
Web image. Web creates `/workspace/.codex-web-internal/.uploads` and the CLI can read
the same paths after restarts. To use another shared mount, set
`CODEX_WEB_UPLOAD_DIR` on Web to its existing absolute path.

The project picker hides the active `.codex-web-internal` directory under both workspace
paths. Web creates it at startup, so the workspace root is no longer
empty. Clone repositories into subdirectories. If the root must stay empty
or is itself a worktree subject to `git clean -fdx`, use a separate persistent
mount at the same path in both containers and point Web there instead.

The `.codex-web-internal` directory has its own `.gitignore`. Uploads are accessible to
processes with workspace permissions and may be included in backups.
Web keeps them indefinitely by default. To enable automatic deletion, set
`CODEX_WEB_UPLOAD_RETENTION_DAYS` on Web, for example `"30"` for 30 days.
Web checks only `.uploads` at startup and once a day. Other directories
under `.codex-web-internal` are unaffected. Web removes
regular files matching its generated upload names after the specified number
of full days since their last modification. Reading a file does not reset
the clock. Older chats can lose access to expired files. Keep unrelated
files outside this directory. Unset, empty or `0` disables cleanup. Invalid
values also disable cleanup and log a warning.

If the configured parent is missing, relative or unusable, Web logs a warning
and falls back to private temporary storage. An empty `CODEX_WEB_UPLOAD_DIR`
selects temporary storage explicitly. This is also the default outside Docker
when unset. Earlier temporary files are not migrated or scanned. Web cannot
verify the CLI mount. To check it, upload a TXT file and run
`docker compose exec codex-cli cat '<returned fsPath>'` with its exact path.

Only the CLI joins the outbound bridge. Its additional internal network is
available for optional MCP/sidecar services. The frontend uses a separate
internal network with a localhost-published port; it has no independent internet
access. Optional Desktop account/feature/cloud requests may fail there while
the core app-server workflow remains available. For Nginx Proxy Manager, attach
the proxy to this project's `web_access` network, remove `ports`, and forward to
`codex-web:8214`. Set `CODEX_WEB_BASE_PATH` for subpath hosting and forward that
prefix unchanged. A proxy is optional for local use.

The example applies `seccomp=unconfined` and `systempaths=unconfined` to the CLI
for bubblewrap namespace and `/proc` operations; these relax Docker restrictions
without granting `SYS_ADMIN`. AppArmor relaxation is commented out and should
only be enabled if the host blocks the sandbox. The frontend retains Docker's
default security settings. The commented `MCP_API_TOKEN` is a generic credential example;
replace the variable name with the one your MCP server expects and configure
the server separately. Passing the variable alone does not configure MCP. `host.docker.internal`
provides host-service access through Docker's host gateway.

The built-in Web login is disabled by default. Anyone who can
reach the UI can operate the connected Codex instance with that instance's
permissions. Keep the app-server private and place an authentication layer or
VPN in front of the web UI before exposing it beyond a trusted network.

### Choosing a supported CLI version

The [pinned CLI release](dependency-pins.json) is the supported release
for this Web revision. The Compose example, all-in-one image, native test binary
and real-container integration suite all target that release.
Other CLI versions may still work; they are not tested or guaranteed.

The example selects the supported release by default. Remove an older
`CODEX_CLI_VERSION` override from the Compose project's `.env`, or set it to the
version pinned in the example. Deployments already using the 0.164.0 socket layout keep those mounts.
Deployments using the original 0.155.1 layout also need the migration below.

### Migrating an existing stack to the shared socket layout

CLI 0.155.1 placed the socket directly at `/run/codex/app-server.sock`.
The supported CLI leaves a symlink there and places the physical socket in
`/tmp/codex-daemon-1000/`. Containers have separate `/tmp` directories;
sharing only the old volume therefore exposes the link without its target.

Update an existing Docker Compose deployment as follows:

1. Use the CLI release pinned in the [example Compose file](examples/docker-compose.yml).
   Set your own image tag or `CODEX_CLI_VERSION` override to that version.
2. Keep `codex_socket:/run/codex` in both services and add
   `codex_daemon:/tmp/codex-daemon-1000` to **both** services.
3. Add the top-level `codex_daemon` volume definition from the
   [example Compose file](examples/docker-compose.yml). Both socket volumes
   use tmpfs, UID/GID 1000 and mode `0700`; change the old `codex_socket`
   option from `mode=0770` to `mode=0700`.
4. Stop both services and remove their stopped containers so they release
   the socket volume. Remove **only the old transient socket volume**
   corresponding to `codex_socket`. Docker Compose normally prefixes its
   actual name with the project name; confirm its mount was `/run/codex`.
   Editing the YAML alone does not update options on an existing named volume.
5. Redeploy/recreate both services. Docker creates the socket volumes with
   the new options. Keep `CODEX_APP_SERVER_URL=unix:///run/codex/app-server.sock`
   and the existing `app-server --listen` command.

The socket volumes hold temporary connection files only. Preserve the existing
account, web-state and workspace volumes and their deployment-specific names.
**Do not use `docker compose down -v`**, which would remove other stack volumes
as well. Changing the CLI tag alone is insufficient for this migration.

These paths assume both containers run as UID 1000. For a custom numeric UID,
adjust the daemon path in both mounts and the ownership of both socket volumes.
The protected directory must be mounted at the same absolute path in both
containers so the symlink resolves.
## All-in-one image

The optional image combines this Web build with the **same pinned CLI version**
as the default Compose app-server. The CLI runs as UID 1000 and the Web process as UID 1001. A local Unix socket relay connects the Web user to the CLI;
the CLI's protected socket target remains in the same container, so it needs no
shared socket volume. The app-server does not expose a network port. One
persistent volume at `/data` contains `cli/` (CLI login/history), `web/` (Web state), `workspace/`, `auth/` and `codex-web/` (installation migrations). The image maps `/workspace` and
`/home/node/Documents/Codex` to the same `workspace/` directory. The image includes
`codex`, `codex-code-mode-host`, `codex-bootstrap`, Bubblewrap, Git, SSH and
Ripgrep. It supports `linux/amd64` and `linux/arm64`.

```sh
docker compose -f examples/all-in-one.compose.yml up -d
docker compose -f examples/all-in-one.compose.yml exec codex codex-bootstrap device-auth
docker compose -f examples/all-in-one.compose.yml exec codex codex-bootstrap status
docker compose -f examples/all-in-one.compose.yml exec codex codex
```

Complete device authorization, trust `/workspace` in the interactive CLI, then
open `http://127.0.0.1:8214/`. Set `CODEX_WEB_BASE_PATH` for a reverse-proxy
subpath. The image's healthcheck requires both the Web endpoint and app-server
socket. Restarting the container restarts both processes; the data volume retains
authentication and thread history. The two-container example uses different
volume names, so switching an existing installation requires an explicit data
migration.

### Optional Web login

Set `CODEX_WEB_AUTH_ENABLED=1` in the project `.env` or Compose environment,
then start the container. If no Web account exists, the Web URL opens a setup
form instead of Codex. Read the one-time setup code with
`docker compose -f examples/all-in-one.compose.yml logs codex` and enter it with
a username and a password of at least 12 characters. The code changes on each
restart until setup is complete. The Web login covers static assets, APIs, uploads and the IPC WebSocket.
A successful login issues a 12-hour HttpOnly, SameSite=Lax session. Open the
profile menu and choose **Sign out of Codex Web** to end the browser session
while keeping the CLI signed in. Sign-out and expiry close that session's
WebSockets and status streams. A restart
invalidates all sessions. Set `CODEX_WEB_AUTH_COOKIE_SECURE=1` for browser-facing
HTTPS, forward the original Host header and allow WebSocket upgrades.

To add a second factor, choose **Enable authenticator** in the profile menu,
re-enter the account password, scan the QR code in a TOTP app and confirm a
code. Save the displayed single-use
recovery codes separately. Future logins require the password and an authenticator
or recovery code. Enrollment signs out other sessions. Existing accounts keep
their password and enroll voluntarily.

#### Account storage and upgrades

The Web process stores the salted scrypt hash, optional TOTP secret and recovery
code hashes in `credentials.enc` (AES-256-GCM). By default it generates a
32-byte binary key at `keys/auth.key` under `CODEX_WEB_AUTH_DIR` (default
`/data/auth`). A backup of this directory includes the key. The two-container
example places its account under the persistent Web home. Keep any previously
configured auth path and volume when updating an existing deployment.

To protect a copied data volume, mount a separate key file read-only, set
`CODEX_WEB_AUTH_KEY_FILE` to its absolute container path, and back it up separately.
No manual key generation is needed in the default configuration. On first
initialization with Web login enabled, the application creates the key automatically
and reuses it on subsequent starts.

Only when preparing a separate read-only key mount for a new installation, generate
32 random bytes with `openssl rand -out auth.key 32` in a private directory before
starting the container. Alternatively, let the application generate its default key
first, stop the container, then move that key to the separate mount. For an existing
installation, always move the **existing key** while stopped. Generating a replacement
key would prevent decryption of the existing account. In split mode the Web UID needs read access and the CLI UID must
have no access (for a normal Linux bind mount use owner 1001 and mode 0400).
A missing or incorrect configured key stops login initialization.

The first startup with Web login enabled migrates the existing `credentials.json`.
It reads back and verifies the encrypted file before removing the old copy.
The all-in-one installation records completed versions by area in
`/data/codex-web/migrations.json`, including `web-auth`. Standalone Web deployments
can choose a persistent metadata directory with `CODEX_WEB_MIGRATIONS_DIR`.
Keep a pre-upgrade backup for use with older images.

### All-in-one process users

The example Compose file supports two startup modes.

| Mode | Compose environment | PID 1 and Web | CLI |
| --- | --- | --- | --- |
| Initialize as root (default) | Leave both variables unset | 1001 | 1000 |
| Start directly without root | `CODEX_WEB_RUN_AS=1000:1000` and `CODEX_WEB_SHARED_UID=1` | 1000 | 1000 |

Usually leave both unset. In the default mode the entrypoint replaces itself
with unprivileged tini after setup. Each user supervises its own processes.
Anonymous pipes coordinate shutdown across UIDs. Do not add Docker's
`--init` or Compose `init: true`, which would leave an extra parent process.
Docker still defaults to root for new `exec` commands and health probes in
this mode. The built-in probe immediately switches to the CLI user.

For a completely unprivileged start, put both settings in the Compose
`.env` file or stack variables. Compose substitutes `CODEX_WEB_RUN_AS` into
`user:` before creating the container. With plain Docker use
`--user 1000:1000 -e CODEX_WEB_SHARED_UID=1`. The image never silently
switches to a shared UID. Setting only `CODEX_WEB_SHARED_UID=1` retains
root initialization and runs both services as UID 1000.

A fresh named volume works directly. For an existing volume, stop the stack
and back it up first. UID and GID 1000 must be able to create missing data
directories and update CLI, workspace, Web, auth and migration files.
After a split-user run, prepare ownership of the private Web directories
(`web`, `auth`, `codex-web`) and their contents for UID 1000 on the host.
Keep them private. An external key must remain readable by the selected Web
UID. Keep the same key. Account migration still runs without root, but
ownership cannot be repaired automatically.

The all-in-one initializer starts as root to set ownership on new and existing
mounts, then launches both services unprivileged. The CLI keeps UID 1000 and
its home. The shared workspace uses group 1000. The `workspace-access` migration
copies existing owner permissions to that group on ordinary CLI-owned workspace
files and directories. Web state, credentials and migration metadata belong
to the Web user. Bind mounts must support Linux ownership changes. The initializer
makes the top-level `/data` directory root-owned. For an unprivileged console use
`docker compose exec --user node codex sh`. The usual `codex` and `codex-bootstrap`
commands automatically run as the CLI user.

**Shared UID opt-in** — `CODEX_WEB_SHARED_UID=1` runs both services as UID 1000.
CLI commands can read and replace Web credentials, access any key readable by
the Web process and generate TOTP codes. This also applies to separately mounted
keys. Deployments explicitly forcing Docker user 1000 require this option and
writable data directories.

To temporarily turn off login, set `CODEX_WEB_AUTH_ENABLED=0` and recreate the
container. To reset the Web account including TOTP enrollment, run
`docker compose -f examples/all-in-one.compose.yml exec codex node /opt/codex-web/docker/web-auth-reset.mjs reset`,
then restart and use the new setup code. Offline recovery with a valid key also
supports `run --rm --entrypoint node codex /opt/codex-web/docker/web-auth-reset.mjs reset`.

### Moving from the earlier three-volume example

Stop the old all-in-one container and back up its CLI, Web and workspace
volumes. Create a fresh `codex_all_data` volume with this Compose file and copy
the old CLI volume contents to `/data/cli`, Web contents to `/data/web`, and
workspace contents to `/data/workspace`, preserving UID/GID 1000 and file modes.
Do not mount an old CLI volume directly at `/data`: its files would be at the
wrong level. Start the new container, verify login/history and workspace files,
and retain the old volumes until the migration is confirmed. If using a bind
mount instead, supply one host directory writable by UID/GID 1000 at `/data`;
the image creates its subdirectories on first start.

The combined example defaults to `all-in-one-latest`. For a specific release,
set `CODEX_ALL_IN_ONE_IMAGE` to the full image name with its versioned tag.
To follow tested `main` commits, switch to the commented `all-in-one-edge`
image line. Pull and recreate the container to update it. The CLI is pinned
inside both image types and is upgraded only with the supported image/test pin
after required integration checks. The image records its CLI version in the
`org.opencontainers.image.codex-cli-version` label.

Codex's inner Bubblewrap sandbox needs `seccomp=unconfined` and
`systempaths=unconfined` in the tested Docker setup. **These settings apply to
the entire all-in-one container, including the Web process.** The separate
Compose stack confines the Web container with Docker's defaults, so it remains
the recommended option when this separation matters. The all-in-one example
binds Web to loopback only. Use the optional login with HTTPS or a VPN before
making the UI reachable beyond a trusted network; anyone who can sign in can
operate Codex with the container's permissions. Hosts that disable unprivileged
user or mount namespaces can still block Bubblewrap despite these two Docker
options; check the host policy if CLI commands report namespace errors.

To build locally from the checked-out Web source, use
`docker build --target all-in-one -t codex-web:all-in-one .`. A plain
`docker build .` still builds the CLI-free Web image.

## Docker Hub publishing

Both variants share [one Docker Hub repository](https://hub.docker.com/r/0to99/codex-web-docker).
Both Compose examples default to stable. To use Edge, comment out the active
`image:` line and uncomment the one below it. Environment overrides still apply.

| Image | Edge | Stable |
| --- | --- | --- |
| Standard (split deployment) | `edge` | `vX.Y.Z`, `latest` |
| All-in-one | `all-in-one-edge` | `all-in-one-vX.Y.Z`, `all-in-one-latest` |

Main pushes and explicit Dependabot merge dispatches wait ten minutes
and check that the exact commit is still current. A manual publish on
`main` skips the wait. Integration and platform smoke tests gate both images.
The shared publisher builds by digest, verifies both provenance bundles
against the commit, ref and signing workflow, then rechecks eligibility.
Registry tags are updated and checked sequentially. A registry failure
can leave a partial update. After both Edge images are verified, the
publisher updates the lightweight Git tags `edge` and `all-in-one-edge`
independently. If one update fails, the other still runs and the workflow
reports failure. Moving either Git tag cannot trigger publication.

### Stable releases

[Create stable release](.github/workflows/stable.yml) signs an annotated
version tag for a tested commit from `main`. On a new stable tag push,
[Stable release](.github/workflows/release.yml) checks the validation record
or reruns the tests. The [publisher](.github/workflows/publish.yml) verifies
both version tags and both stable aliases before creating the GitHub release.

### App-server image compatibility checks

[`dependency-pins.json`](dependency-pins.json) records the supported CLI version,
companion image digest and native package checksums. The all-in-one image uses
the same source digest, and Nix and CI use the recorded native checksums.

Required integration checks cover chat creation, saved history, restart/reconnect,
mobile layout, reload and offline pairing using both the native binary and the
actual companion image. Additional checks cover the built Web image, MCP startup
timeouts, workspace routing, and the combined image. CI verifies the Compose
version, fresh tmpfs socket permissions, cross-container socket links and shared
workspace aliases. Failures block publication.

To prepare a candidate, run `python3 scripts/update-codex-cli.py VERSION`.
It updates the shared pin and syncs the Docker and Compose defaults.
Review the candidate against the repository's PR checks before merging it for
edge publishing. Older CLI versions and floating `latest` images are not
compatibility targets. Live OpenAI enrollment and phone sign-in remain outside
the offline suite.
