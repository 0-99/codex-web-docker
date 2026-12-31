# upgrading

instructions for upgrading codex-web to point at a new version of upstream
Codex Desktop.

## backing up

we will start by generating a scratch directory and backing it up. first, let's
get the `scratch` directory to a known state by running the following

```bash
rm -rf scratch scratch-backup # remove existing past scratch directories to start from clean state
DEV=1 nix develop --command yarn run prepare:asar 
mv scratch scratch-backup
```

the `scratch-backup` directory holds the patched, working version of codex-web.
we will use this when moving the patches over to the new version to understand
the context the patches were being applied in.

## updating urls

there are a few places to update next.

1. `appVersion` in default.nix and `hash` in `codexZip`.
2. `APP_VERSION` in ./scripts/prepare

then temporarily comment out the patch lines in ./scripts/prepare_asar and run

```bash
DEV=1 nix develop --command yarn run prepare:asar 
cp -r scratch scratch-new-version-unmodified
```

## upgrading the codex-cli version

Target the latest published stable Codex CLI, independently of the CLI bundled
with the Desktop archive. Only that release is supported; other versions may
work without a support guarantee.

Run `python3 scripts/update-codex-cli.py VERSION` to update the version, companion
image digest and four native package checksums in `dependency-pins.json`. Nix and
CI read the Codex CLI entry directly. The updater syncs the Dockerfile and
standalone Compose defaults from that entry.

After editing the pin directly, run `python3 scripts/update-codex-cli.py --sync`
to refresh the derived values. CI uses `--check` to detect mismatches before
building the image. Both commands work offline.

## porting over patches

now we have a few folders

* `scratch-backup`: patches applied on top of old version of Codex Desktop
* `scratch-new-version-unmodified`: plain extracted new version of Codex Desktop
* `scratch`: working copy we will be modifying

now carefully look at the patches in `patches/` and how they were applied in
`scratch-backup` and bring the changes over to `scratch`. apply them directly
in-tree first. don't worry immediately about updating the patches yet.

## updating patches

once the patches have been made in `scratch`, diff the changes in `scratch`
against `scratch-new-version-unmodified` and update the patches in `patches/`.
always generate the patches by running `diff` and always avoid writing the
patches manually as it's very easy to get them wrong.

once that is done, uncomment the patch lines in `scripts/prepare_asar` and run

```bash
mv scratch scratch-patched-inplace
rm -rf scratch
DEV=1 nix develop --command yarn run prepare:asar 
```

then diff `./scratch-patched-inplace` with the resulting `./scratch` to validate
the patches were applied as expected.

## validation

After preparing the extracted application, run `npm test`,
`npm run build:browser` and `npm run test:browser-runtime`. Require the
**Test real Desktop and app-server offline** workflow for the supported CLI release and
all Docker platform checks before merging. The integration workflow completes
the real browser flows automatically; its failure artifacts contain the screen
and HTML needed to investigate failures. See the offline CI description below
for coverage and the external services it simulates.

A manual browser or phone session is useful for diagnosing an external account
or device problem, but is not a recurring release check. Keep failed checks
blocking until their cause is resolved.

## Maintaining this Docker/web fork

Before merging `0xcaff/codex-web`, start from an up-to-date fork `main` on a
separate branch. Review the extension-boundary table in `ARCHITECTURE.md` and
preserve `docker/`, `examples/` and `DOCKER.md` as fork-owned files. Keep edits to
upstream source files limited to their integration points. Do not include an
unrelated Codex Desktop/CLI version upgrade in a feature change.

For the external app-server integration, verify these invariants after a merge:

1. `main.ts` still installs `installWebRuntime` and serves injected assets at the
   configured base path, including direct links to nested routes.
2. Browser IPC advertises `navigator.languages`; dispatch runs within the locale
   context and the Electron locale methods use it. Upstream's explicit
   `localeOverride` must remain authoritative.
3. Verify that the actual local-host factory enables
   `continueWaitingForStdioInitializeTimeout` and the timeout callback keeps
   initialization pending. The former fork timeout patch is no longer needed.
   Port `test/initialize-timeout.test.mjs` to the new bundles, including its
   checks of other transports. Do not disable upstream deadlines globally.
4. Check the pinned app-server protocol for `initialize` + `initialized`,
   `thread/resume` parameters and thread lifecycle notifications. Preserve
   session configuration without replaying start/fork/history payloads.
5. Require the **Test real Desktop and app-server offline** workflow. It opens
   the actual extracted Desktop in Playwright, rather than a modeled layout,
   and exercises persisted chats, mobile resizing, process restart recovery
   and the real connection screen's pairing action.
6. Release publication also calls that workflow. The current native binary, its
   supported companion image and all Docker platform checks must pass before
   the image publishing job can run.
   Routine updates do not require repeating manual phone checks.

Validation (after preparing the extracted application):

```sh
npm test
npm run build:browser
npx playwright install chromium
npm run test:browser-runtime
```

`npm test` covers proxy recovery, retry configuration, locale isolation, status
transport/SSE and existing base-path behavior. Browser tests cover visible
countdowns, recovery, draft preservation and mobile/desktop viewport sizing in
a small chat-layout fixture. Docker CI additionally builds every supported
architecture, checks initialization with an unavailable app-server, verifies
finite retry exhaustion, and creates/reuses a fresh named Codex-home volume.

### Offline integration CI

The built-image browser check covers issue #22 through the actual New Project
form: open Add, cancel with the button and Escape, preserve the project name,
navigate real container directories, and return the selected folder to the form.
A separate page removes only the picker service override from the shipped preload
and requires that same Add action to fail at opening the picker. This control
guards against a regression test that passes without the Web picker.
The Docker browser workflow repeats with three fresh CLI/Web homes and browser
contexts. Wait for the main surface before selecting a saved conversation: an
absent Skip button can be the blank, asynchronous transition out of onboarding,
and navigation sent in that interval can be redirected back to the welcome
screen. The first pass pauses the real wizard immediately before completion,
replays that premature navigation and verifies that it produces no thread-load
RPC. It then releases completion and opens the saved chat using the real sidebar.
The other passes exercise ordinary startup without that pause. The pinned
onboarding completion marker in `test/integration/runtime-image.mjs` must be reviewed on Desktop upgrades.
One locator handler per page dismisses late model promotions; the explicit
dialog helper must not click the same button, because Playwright would run the
handler first and leave that second click waiting for an already removed target.
Use a separate browser context for the modified-preload picker control, with an
empty cache and service workers blocked so its response interception owns the
module graph. Close the positive page first so this sequential fault-injection
control has one active renderer. Activate its tab and install its own promotion
handler.
Wait up to 60 seconds for the control's main project selector before interacting:
the CLI fixture already delays thread/start by 25 seconds, in addition to cold
renderer initialization. The targeted Add-to-picker assertion retains its
separate eight-second deadline.
Failure screenshots, HTML, visible text and requested routes are retained as
built-image browser artifacts, including failures before the folder picker.

The required container is recorded under `packages["codex-cli"]` in
`dependency-pins.json`.
The workflow executes the pulled image with its normal entrypoint and verifies
its digest and CLI version; it does not substitute a host binary. The image runs
as the runner UID with a fresh test home and the repository mounted at the
identical absolute path. A separate native job tests the same CLI release.

Historical CLI versions and floating upgrade candidates are outside the matrix.
Propose a CLI update by changing all pins together and requiring the native,
container, built Web image and all-in-one checks. Never replace the supported
tag with `latest`.

Container cases create a network namespace using a Docker container with
`--network none`. The host test runner joins that namespace; each actual CLI
container joins it too. Only loopback connects the CLI, local model fixture and
browser/backend. Docker's daemon remains outside the namespace for lifecycle
operations, and downloaded images are referenced by digest during execution.
A restart stops the real CLI container and launches another with the same test
home so the persistence checks also cover container lifecycle. Container cases
use the real CLI Unix listener, matching the Compose service and exercising
socket access. CI creates the example's tmpfs socket volume with UID/GID 1000,
checks its permissions and actual listener healthcheck, and verifies both
workspace aliases on a fresh named volume. Integration containers use the
example's CLI security options. Account homes stay separate.

`.github/workflows/integration.yml` prepares the actual Desktop and downloads
the checksum-pinned CLI package specified by `dependency-pins.json`. The binary
and companion image target the same stable release. It then starts a new Linux
network namespace with loopback as its only interface. Tests fail closed if
they are invoked without that isolation. Downloads and browser installation
happen before entering the namespace; test execution has no internet access.

The real app-server uses a fresh test-only Codex home, a dummy local credential
and a local Responses API fixture. Tests create a persistent conversation,
complete a turn, stop and restart the app-server process, check the retained
history and continue the same thread. No production account or paid model is
used. The browser test loads the real Desktop beneath a nested base path,
resumes saved history, sends a turn and checks mobile composer sizing and draft
preservation through reconnect. Failures retain screenshots and HTML in the CI
artifact.

The pairing gateway forwards normal requests to the real CLI, while replacing
only cloud enrollment and pairing-code creation with deterministic replies.
Playwright must find the action in the actual connection screen and display the
returned code. This covers our observer, HTTP route, same-origin request and
Unix/WebSocket RPC path. It does not sign a real phone into ChatGPT or validate
OpenAI's enrollment service. A real device check is needed only when diagnosing
that external flow or changing its protocol, not as a recurring release gate.

Do not publish a release as part of validation. Submit the branch as a pull
request and review its checks before merging or creating a release separately.

### Upstream upgrade completed on 2026-09-20

The earlier audit used common ancestor `8cc728d` and fork baseline `d6c244d`.
Both that baseline and the runtime feature branch conflicted with upstream
`0dfdc10` in `src/server/main.ts`. The merge includes that upstream revision
as a merge parent, including Desktop `26.901.41123`,
the upstream CLI pin `0.153.3`, and per-tab renderer ownership.

The merge retains our base-path setup while taking upstream's renderer factory,
message-port buffering, tab isolation and browser IPC reconnect behavior. The
entire asynchronous IPC dispatch stays inside `withBrowserLanguages`, including
the `rendererReady` wait. Tests verify isolated replies, new renderer IDs after
reconnect, early MessagePort delivery and browser locale isolation.

The new Desktop already enables `continueWaitingForStdioInitializeTimeout` for
the local host. The former `app-server-initialize-timeout.patch` and its prepare
hook have therefore been removed. The regression test executes the actual
upstream timeout callback and verifies its local-host factory setting. There
are no fork-only extracted-code patches left from this feature set.

The new CLI schema was checked for `thread/resume`. Creation-only `serviceName`
is no longer forwarded; `serviceTier` and `runtimeWorkspaceRoots` are retained.
The Docker image still excludes the CLI: its app-server is deployed separately.
A real CLI initialization handshake was checked locally; starting a real thread
requires sandbox facilities unavailable in this work environment. Thread
recovery ordering, retries and failure handling are covered by mock-server tests.

For each future candidate, perform a read-only merge probe without changing
the working tree or index:

```sh
git fetch upstream main
git merge-tree --write-tree HEAD upstream/main
```

Configure `upstream` as `https://github.com/0xcaff/codex-web.git` if it does not
exist. Exit status 1 identifies merge conflicts; a successful textual merge does
not validate Desktop patches or runtime behavior. Run the validation steps above
after resolving and preparing the upgrade branch.

### Scheduled update proposals

The **Propose upstream sync** workflow compares `main` to `0xcaff/codex-web:main`
and opens a PR from that upstream branch when the fork is missing commits.
New upstream commits update the same open PR. Review the diff and run the
Docker and offline integration checks. If GitHub reports a conflict, prepare a
local branch with the upstream merge and open a replacement PR. Use a merge
commit for upstream syncs so later comparisons can see the integrated commits.

The **Propose stable Codex CLI updates** workflow opens a separate PR for a
new stable CLI release once the companion image supports amd64 and arm64.
It updates the Docker and Compose pins, Nix checksums and test fixture
together. Merge the CLI PR after the PR checks pass. The main publisher runs
the integration and smoke suites again before pushing `edge` and
`all-in-one-edge`.

Both workflows use GitHub's built-in token. Enable **Allow GitHub Actions to
create and approve pull requests** in the fork's Actions settings to allow PR
creation. GitHub may ask for approval to start the checks on workflow-created
PRs. To check for updates immediately, run either workflow manually from the
Actions tab on `main`.

### Upstream upgrade candidate prepared on 2026-10-18

This candidate merges upstream `2424e85` (2026-10-15), including Desktop
`26.1007.30912`, the Nix-only CLI pin `0.162.0-alpha.17.2`, reconnect shim fixes
and the Statsig bootstrap retry limit. The CLI-free Docker build still connects
to an independently versioned app-server; no Compose settings or volumes change.

The two source conflicts were resolved by retaining the fork's asset injection,
locale context and server return value while taking the upstream package
entrypoint, which initializes network policy before app startup. Both the
build-revision patch and upstream bootstrap retry patch remain in prepare_asar.

The Desktop tool integration now uses separate plugin and legacy override
factories. Guard those factories only: replacing the entire transport override
list would also discard the new authentication and workspace settings. The
regression tests execute the patched factories and verify those other settings
survive. The build-revision item has moved into the new profile Help submenu.

The connection screen now also has a **Set up** state, and the English empty
state says **Add device**. The pairing observer and browser fixture cover those
states in English and German. The actual Desktop test also covers the new
app-shell root, whose inline `100svh` height replaces the earlier viewport
class on this route. The fork overrides both wrappers with the visual viewport
height; the CI test verifies that the actual composer follows it.

The experimental schema generated by CLI `0.162.0-alpha.17.2` retains the proxy's
thread-resume configuration fields and the remote-control enable/pairing
requests. The offline real-CLI integration workflow supplements this schema
check with persisted conversations and process restart recovery on both tested
versions. Compatibility with other CLI versions is outside that test matrix.

### Browser window focus

The first-run logo animation waits for `electron-window-focus-changed` before
advancing. The hidden server-side Electron windows do not represent browser tab
focus: their creation order can leave an active tab reported as unfocused and
keep onboarding on the logo indefinitely.

The browser shim answers focus requests from `document.hasFocus()` and document
visibility, forwards browser focus/blur/visibility changes to its own renderer,
and replaces synthetic backend focus events with that tab's current state.
Preserve this behavior when updating the preload or IPC bridge. Unit tests cover
conflicting backend events, background tabs and independent tab listeners; the
real Desktop integration completes onboarding during five fresh starts per CLI.
Both the CLI and web backend receive the same test-only `CODEX_HOME`; a fresh
Electron user-data directory alone does not isolate `.codex-global-state.json`.
The test checks that onboarding has not been completed at each cold start.
Resources share a reverse-order cleanup stack: stop the browser, backend and
app-server before deleting the shared Codex home. Every disposer must run even
if another fails, so an `ENOTEMPTY` cleanup race cannot leave processes alive
until the workflow timeout. `test/integration-cleanup.test.mjs` guards the order
and error handling.

Desktop integration failures retain separate RPC, screenshot and HTML files for
each cold start. Startup, onboarding and logo-animation inputs are observed by
the test without changing their decisions. All diagnostics use isolated dummy
accounts and a local model fixture.

### Current companion CLI and legacy socket migration

The Compose image defaults to the CLI release pinned in the integration fixture. Both the
native binary and actual companion image have required integration checks.
Deployments using the original 0.155.1 layout must migrate when upgrading;
those already on the 0.164.0 socket layout retain their mounts. The current CLI publishes
an absolute rendezvous symlink into `/tmp/codex-daemon-<UID>`. Share this physical
socket directory as well as the alias directory between the CLI and frontend;
use UID/GID 1000 and mode 0700 for both tmpfs volumes. Existing stacks must
recreate the transient alias volume to replace its old 0770 options and add
the new daemon volume. Preserve all account and workspace volumes. See the
Unix-socket migration instructions in DOCKER.md.

The container test shares the physical daemon directory with the host at the
same path. The Compose probe checks that a separate container can resolve the
symlink with only the declared mounts. Listener failures include the symlink
target, connection error and app-server log.


### Upstream sync on 2026-11-27

Upstream main through `7045904` repairs the New Project folder picker, Electron
HTTP request lifecycle, headless native-image startup and build preparation.
Its attempted Desktop `26.1103.32239` upgrade was reverted upstream, so the
bundled Desktop remains `26.1007.30912`. Preserve the fork locale context and
both diagnostic environment names when resolving the Electron shim merge.

### Desktop 26.1209.22210

Upstream through `d1a0a46` splits Desktop across `app.asar` and `webview.asar`.
Extract both into the same tree using Node.js 24. Check the entry scripts, the
primary module URL in the HTML meta element and both Rspack public paths in
`scripts/prepare_web_assets.mjs`. A successful HTML response alone cannot
verify a nested deployment. Open a deep link and check lazy module requests.

Desktop also invokes a separate CLI helper before the normal chat handshake.
Compare both `--print-startup-config` and `--startup-oauth` against the pinned
CLI when upgrading. The helper uses the external server's version and policy.
The startup helper reports connection attempts and retry deadlines. Only the
chat relay may signal readiness or restore threads. Check both timer sites
and the headless recovery path in `app-host-startup-retries.patch`. Run
`node --test test/integration/startup-retries.mjs` after preparing Desktop
to verify finite retries across the 30-second deadline and both exit actions.
Keep the post-initialize faults and gateway challenge in that fixture. Check
that Desktop still validates the sign-in destination before the Web handoff,
clears it after login and never opens a second helper on policy failure.

For Local Work, compare Desktop's Linux executor arguments, registry URL and
`CODEX_TPP_LOCAL_EXECUTOR_CLI_PATH` lookup with `docker/local-work-executor.mjs`.
Review new flags before accepting them because `process/spawn` runs outside
the Codex sandbox. Check that `app-host-local-work.patch` still gates startup
before registration. Run `node --test test/local-work.test.mjs` after preparing
Desktop and check the pinned CLI's process notifications on upgrade.

Review the numbered startup and onboarding chunks in `test/integration/desktop.mjs`
and `test/integration/runtime-image.mjs` together. Preserve the real onboarding
decision and the negative control for early navigation when moving the probes.

Run `node --test test/integration/attachments.mjs` after preparing Desktop
and installing Playwright Chromium. Check the return shape of
`fileAttachments.pickFiles` and the folder path convention against the new
app host. Compare the image suffix list in the upload route with Desktop's
picker classifier (module `Ymp9` in the attachment test). Desktop looks at
the temporary file path first, even when the display label has an extension.
Port the preview URL builder and validator together, including the
module IDs in the test. The built-image test also opens the actual composer
menu and cancels the picker before sending a message. Keep this check even
if the service tests pass, since Desktop may change how the menu calls it.

Regular and project ChatGPT chats share Desktop's `performProgressRequest`
upload path (#38). Its response handler calls `getUploadProgress()` before
reading the response. If the Electron shim lacks this method, even HTTP 201
can surface as an upload failure. When upgrading Desktop, check the bundled
handler against `src/server/electron/net-request.ts` and update the bundle
path and method extraction in `checkChatGptUploads` if they change.

The loopback test checks the uploaded bytes, final progress and HTTP response
for picked PNG and TXT files and a simulated clipboard image. In both chat
types, also verify signed-in file selection and OS clipboard paste manually.

### Composer and protocol regressions

The five existing Desktop cold starts also exercise image paste, drop and
file selection with synthetic PNGs. Both CLI variants must deliver one image
of the expected color to the local model endpoint. Keep temporary browser
images inline in the Desktop input builder (module `OoLr`). The companion
container shares workspaces with the Web host and has its own temp directory.
Keep the command approval cases on both CLI variants. The gateway inserts an
approval during a real turn and consumes the mobile dialog's reply locally.
No command is executed. Review the request and decision shapes against the
generated CLI schema in `test/integration/cli-contracts.mjs` on upgrades.

Chromium simulates visibility changes and keyboard geometry alongside real
viewport resizing. Check physical keyboard behavior, OS clipboard access and
app suspension on a phone when changing these integrations. The browser auth
test covers simultaneous desktop and phone sessions. The proxy test cuts the
connection after an assistant delta and checks that recovery sends no second turn.
