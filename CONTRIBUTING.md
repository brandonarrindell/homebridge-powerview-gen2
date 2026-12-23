# Development

Use Node.js 26.5 or later in the 26.x series, [Blood](https://blood-lang.org/) 0.0.19 and Clang. Linux x64 builds also require GCC. The plugin is written in Blood and compiled to a native Node-API module. JavaScript is used only in the tests.

```sh
npm ci --ignore-scripts
npm test
```

The tests run the plugin inside Homebridge against a simulated hub. They never contact a real one.

## Source

- `src/protocol.blood`, `scenes.blood`, `shades.blood` and `policy.blood` hold the hub protocol and decisions. They have no side effects.
- `src/node.blood` wraps Node-API. The remaining files connect Homebridge, timers and HTTP requests.

One request runs at a time. Commands go ahead of position checks. A failed movement is never retried. Only an acknowledged change of target for a moving shade is sent again.

## Package

`npm run package` builds a native archive for the current platform in `out/`. Installation runs no build scripts.

## Releases

Push a new version tag such as `v1.2.3` to publish the tested Linux x64 archive to npm. GitHub Actions sets the package version from the tag in its checkout. Stable versions go to `latest` and prereleases such as `v1.2.3-beta.1` go to `next`.

Use **Actions → Publish to npm → Run workflow** to test a proposed tag without publishing it.
