# codex-web

a browser frontend for codex desktop, running on a machine you control.

> This fork also provides a CLI-free multi-architecture Docker image
> that connects to an external `codex app-server`. See [DOCKER.md](DOCKER.md).
> [`ghcr.io/icoretech/codex-docker`](https://github.com/icoretech/codex-docker)
> is one possible companion image when running the Codex CLI in another
> container, but it is not a dependency. The app-server does not have to run in
> Docker; it can also run natively on the Docker host or on another reachable
> system. Any setup can be used if it provides a compatible `codex app-server`
> over `ws://`, `wss://`, or a shared Unix socket.
> The Docker frontend can optionally be hosted below a URL path such as
> `/my/example/subdir/` by setting `CODEX_WEB_BASE_PATH`; `/` remains the
> default. Static assets, navigation, uploads, and WebSockets use the configured
> path automatically.
> The [example Compose file](examples/docker-compose.yml) provides a standalone stack.
> Its default [pinned CLI release](dependency-pins.json) is the sole supported
> and required CI target for that Web revision.
> Use the example from the Web release you deploy. With the example from
> `main`, set `CODEX_WEB_VERSION=edge` in the Compose project's `.env` to pair
> the candidate CLI with the tested edge Web image.
> Other CLI versions may work, but are not tested or guaranteed. Run
> `docker compose -f examples/docker-compose.yml up -d`; no existing networks
> or volumes are required. See [first-time setup](DOCKER.md#docker-compose).
> See [image compatibility and upgrades](DOCKER.md#app-server-image-compatibility-checks)
> for the pinned baseline and upgrade checks. Do not use a floating `latest` tag
> as the supported CLI baseline.
>
> For a single-container installation, use the additional
> [`all-in-one` image and Compose example](DOCKER.md#all-in-one-image).
> It bundles the CI-supported CLI version with this Web build, uses one data
> volume, and offers an optional Web login with browser-based setup. The separate
> containers above remain the recommended deployment when process isolation
> matters.
>
> The combined image starts as root for setup, then runs even PID 1 without
> root privileges. To start without root at any point, set both
> `CODEX_WEB_RUN_AS=1000:1000` and `CODEX_WEB_SHARED_UID=1` in the example
> Compose environment. [Check volume permissions before switching](DOCKER.md#all-in-one-process-users).
>
> **Shared UID opt-in** — The all-in-one image uses separate Linux users by
> default. Setting `CODEX_WEB_SHARED_UID=1` gives CLI commands access to the
> Web account files. They can read or replace credentials, read the encryption
> key (including a separately mounted key), and generate authenticator codes
> for an enrolled account. See [Web login, keys and upgrades](DOCKER.md#optional-web-login).

https://github.com/user-attachments/assets/0a33cbd8-741c-412c-9e75-46dfe9324596

## motivation

the agents were never meant to stay trapped in a terminal window for long.
codex desktop brought the power of agents to your local computer, where your
files, credentials, and tools already live.

codex-web brings codex desktop to the browser while keeping the backend on a
machine you control (a linux box in the cloud, your home lab, or a desktop / mac
mini). agents keep running after your laptop closes. you can reconnect from any
device with a browser.

this project aims to be as thin a wrapper as possible to ensure upstream changes
to the codex desktop app can be integrated quickly.

## usage

`codex-web` serves the browser client and hosts the desktop-side bridge. by
default, it listens on `127.0.0.1:8214`.

it will use `codex` from `PATH` if available, or `CODEX_CLI_PATH` if you set
it.

run it with `npx`:

```bash
npx --yes github:0xcaff/codex-web
```

or with nix:

```bash
nix run github:0xcaff/codex-web
```

then open <http://127.0.0.1:8214> in a browser.

Electron shim call tracing is disabled by default. Set
`CODEX_WEB_DEBUG_SHIM=1` to enable bounded diagnostic traces; these can contain
request data. Application warnings and errors remain enabled.

### sign in

ensure the codex cli on the host machine is signed in before starting the
server.

```bash
codex login --device-auth
```

### proxying to app-server (advanced usage)

it’s often useful to run the app server separately, so a crash or restart of
codex-web doesn’t interrupt the codex process executing commands.

it's possible to hook codex-web up to an already-running app server using the
`codex_remote_proxy` script.

start a long-lived app server somewhere:

```bash
mkdir -p /tmp/codex-app-server
cd /tmp/codex-app-server
codex app-server --listen unix://codex-app-server.sock
```

then run `codex-web` with the proxy helper. The fork uses the same Unix
socket for startup policy, gateway sign-in and chat. Set `CODEX_UNIX_SOCKET`
to the absolute socket path. The existing `CODEX_BUFFER_SIZE` remains the
fallback for `CODEX_APP_SERVER_MAX_PAYLOAD`.

```bash
nix shell github:0-99/codex-web-docker github:0-99/codex-web-docker#codex_remote_proxy -c bash -lc '
  export CODEX_UNIX_SOCKET=/tmp/codex-app-server/codex-app-server.sock
  export CODEX_CLI_PATH="$(command -v codex_remote_proxy)"
  codex-web
'
```

`codex app-server proxy --sock ...` is a raw stdio protocol bridge for another
program to use; when run directly in a terminal it will wait for protocol input
rather than opening an interactive prompt.

## security

run `codex-web` only on trusted networks. treat anyone who can reach the
`codex-web` server as someone who can operate codex on the host machine as the
same user running the server.

Enable the optional Web login for a single account. For additional access controls, put an authentication gateway in front or restrict access through WireGuard, Tailscale or an SSH tunnel.

someone with access to the web ui may be able to:

- run commands on the host, limited only by the permissions of the `codex-web`
  server process.
- read or modify files, environment variables, credentials, ssh keys, and other
  local resources that are accessible to that process.
- use the codex / chatgpt account already signed in on the host. this may
  consume usage quota or billing credits, and may expose account metadata shown
  by the app or cli, such as name or email address.

## features

- hostable on macOS, Linux (and anything codex cli + node will run on)
- reachable from the browser
- thin wrapper, so updates should land fast
- working today:
  - subagents
  - inline images
  - editor sidepanel
  - transcription

## roadmap

some parts of the desktop experience are not wired up yet:

- browser panel support, likely rebuilt around iframes
- computer use on linux, which could become a very powerful feature
- terminal support
- git worker integration
- whatever else people find and file issues for

## issues welcome

if something is broken, missing, or rough around the edges, please file an
issue.

using `codex-web` in an interesting way? post about it on x and tag me
[@0xcaff](https://x.com/0xcaff).

using this at a company and need something more tailored? email me and we can
talk.

## alternatives

* [davej/pocodex](https://github.com/davej/pocodex) i used this until the wheels fell off. i needed subagents
  and an inline image viewer. this didn't have them and was having a hard time
  keeping up with upstream codex updates.
* the native codex remote feature (behind a feature flag) is great for
  connecting to remote codex hosts over ssh to manage long running tasks but
  this only works if you have codex desktop on your client device. this means it
  doesn't work on mobile.
* upcoming first party mobile app from openai. `codex-web` exists and works
  today. i can't wait for the mobile app but judging by the other openai mobile
  apps, i'm a little bit skeptical about the quality of the mobile experience.
  time will tell.
