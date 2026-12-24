# Development

Use Node.js 26.5 or later in the 26.x series, [Blood](https://blood-lang.org/) 0.0.19 and Clang. Linux x64 builds also require GCC. The plugin is written in Blood and compiled to a native Node-API module. JavaScript is used for the settings screen and the tests.

```sh
npm ci --ignore-scripts
npm test
```

The tests run the plugin inside Homebridge against a simulated hub. They never contact a real one.

## Homebridge UI tests

The browser tests run Homebridge UI with temporary storage, a local npm registry and a simulated hub.

```sh
npm ci --prefix test/ui --ignore-scripts
npm --prefix test/ui exec -- playwright install chromium
npm run test:ui
```

To use an existing Chromium installation, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its executable.

## Source

- `src/protocol.blood`, `scenes.blood`, `shades.blood` and `policy.blood` hold the hub protocol and decisions. They have no side effects.
- `src/node.blood` wraps Node-API. The remaining files connect Homebridge, timers and HTTP requests.
- `homebridge-ui/` is the settings screen. `hub.js` talks to the hub and uses the compiled plugin to decode the replies. `server.js` creates, edits and deletes room switches.

The settings screen follows these rules:

- It never runs a scene. Requesting `scenes?sceneId=` would.
- It only changes or deletes scenes that it created and that still have the names it gave them.
- The hub moves a shade when the shade is saved in a scene. The server records each position first and returns the shade afterwards, even if the dialog closes.
- If creating a switch fails, or the dialog closes before the switch is saved, its new scenes are deleted.

One request runs at a time. Commands go ahead of position checks. A command that failed or was not acknowledged is never retried. An acknowledged one is sent again only for a moving shade that changed target, or once, within 90 seconds, for a roller that two direct readings show never left its place. A newer press cancels both.

A shade that was not asked to move keeps its last position when it misses position checks, for up to six hours. After a command, three missed checks report a fault.

## Package

`npm run package` builds a native archive for the current platform in `out/`. Installation runs no build scripts.

## Releases

Push a new version tag such as `v1.2.3` to publish the tested Linux x64 archive to npm. GitHub Actions sets the package version from the tag in its checkout. Stable versions go to `latest` and prereleases such as `v1.2.3-beta.1` go to `next`.

Use **Actions → Publish to npm → Run workflow** to test a proposed tag without publishing it.
