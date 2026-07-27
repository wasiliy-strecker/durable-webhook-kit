# Release process

The reusable package is prepared as ESM and CommonJS with declarations and
source maps. Every build is checked with Publint, `@arethetypeswrong/cli`, and
consumer-level `tsd` tests.

## Create a release

1. update the package version and changelog
2. run `pnpm verify` and `pnpm test:integration`
3. create and push the matching tag, for example `v0.1.0`

The release workflow rejects a tag that differs from the package version,
rebuilds and verifies the workspace, creates the package tarball, and attaches
it to a GitHub release.

If the repository has an `NPM_TOKEN` secret, the same workflow also publishes
to npm with provenance. Without that secret, the GitHub release remains fully
usable and the npm step is skipped.
