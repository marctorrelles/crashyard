# Changelog

Every change worth knowing, newest first. Versions follow [Semantic Versioning](https://semver.org/). Release notes are
written from the commit messages, and a release whose migration changes data says so at its top.

## [0.4.4](https://github.com/marctorrelles/crashyard/compare/v0.4.3...v0.4.4) (2026-12-26)


### Bug Fixes

* **retention:** find old rows by an index instead of reading whole tables ([#66](https://github.com/marctorrelles/crashyard/issues/66)) ([93898be](https://github.com/marctorrelles/crashyard/commit/93898beabe82670fc38a595c3e12fb90cd5df804))

## [0.4.3](https://github.com/marctorrelles/crashyard/compare/v0.4.2...v0.4.3) (2026-12-15)


### Bug Fixes

* **ingest:** show an exception's NSError code, signal and Mach exception ([#60](https://github.com/marctorrelles/crashyard/issues/60)) ([43c28d3](https://github.com/marctorrelles/crashyard/commit/43c28d34dc9f321920064280ce08816cf77f7aec))

## [0.4.2](https://github.com/marctorrelles/crashyard/compare/v0.4.1...v0.4.2) (2026-12-12)


### Bug Fixes

* **symbols:** convert big source maps in the SymCache builder ([#55](https://github.com/marctorrelles/crashyard/issues/55)) ([a01d142](https://github.com/marctorrelles/crashyard/commit/a01d142739e086f412f00277f17563816fffb1b1))

## [0.4.1](https://github.com/marctorrelles/crashyard/compare/v0.4.0...v0.4.1) (2026-11-24)


### Bug Fixes

* **monitors:** a late in_progress check-in no longer reopens a finished run ([#46](https://github.com/marctorrelles/crashyard/issues/46)) ([6bd6330](https://github.com/marctorrelles/crashyard/commit/6bd6330d0c19b1100c4941917b8ccb736b77881b))

## [0.4.0](https://github.com/marctorrelles/crashyard/compare/v0.3.2...v0.4.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* after updating, every project whose debug file retention is still 90 days moves to 7, so its debug files and source maps not used for a week are deleted within the hour. The newest of each app is kept. To keep them longer, set Debug file retention in days to another number, such as 91, before updating, or set it back to 90 right after, before the next hourly run.

### Features

* keep unused debug files for 7 days by default ([#40](https://github.com/marctorrelles/crashyard/issues/40)) ([61e9c89](https://github.com/marctorrelles/crashyard/commit/61e9c89f77ba8aa104def2e41467942de6076441))

## [0.3.2](https://github.com/marctorrelles/crashyard/compare/v0.3.1...v0.3.2) (2026-11-05)


### Bug Fixes

* **mcp:** name the issue merge_issues kept ([#26](https://github.com/marctorrelles/crashyard/issues/26)) ([dd44b4d](https://github.com/marctorrelles/crashyard/commit/dd44b4d9f018c5ac98471337bb293cb239f6236b))
* never give a merged or deleted issue's id to a new issue ([#28](https://github.com/marctorrelles/crashyard/issues/28)) ([70e1200](https://github.com/marctorrelles/crashyard/commit/70e120040868d9428cac3a72679f2c63c5cc1874))

## [0.3.1](https://github.com/marctorrelles/crashyard/compare/v0.3.0...v0.3.1) (2026-11-04)


### Bug Fixes

* **update:** check for releases outside GitHub's API limit ([#24](https://github.com/marctorrelles/crashyard/issues/24)) ([42a30f7](https://github.com/marctorrelles/crashyard/commit/42a30f730d457152450d3441d12ac9e11d337bcb))

## [0.3.0](https://github.com/marctorrelles/crashyard/compare/v0.2.0...v0.3.0) (2026-11-04)


### Features

* **grouping:** group events as Sentry does, for every platform ([#19](https://github.com/marctorrelles/crashyard/issues/19)) ([5f79a49](https://github.com/marctorrelles/crashyard/commit/5f79a49e6ab2f54c2ada2df7dcc88827d35a3a4d))
* **settings:** an Updates card with Check now, and a clearer Public URL ([#17](https://github.com/marctorrelles/crashyard/issues/17)) ([36850b4](https://github.com/marctorrelles/crashyard/commit/36850b43dab7f5182d3b75a2456a836e6bcdb9f6))

## [0.2.0](https://github.com/marctorrelles/crashyard/compare/v0.1.1...v0.2.0) (2026-11-04)


### Features

* delete debug files and source maps no lookup has used for the project's retention ([#14](https://github.com/marctorrelles/crashyard/issues/14)) ([821d85c](https://github.com/marctorrelles/crashyard/commit/821d85c86f986eb2aca1a15544e115ce0a100cb8))


### Bug Fixes

* **symbols:** symbolicate with the dSYM, not the executable sent beside it ([#16](https://github.com/marctorrelles/crashyard/issues/16)) ([b2fdb83](https://github.com/marctorrelles/crashyard/commit/b2fdb8306b04bf24eca01194500efb53023acd3a))


### Performance Improvements

* **ingest:** hold small envelopes in D1 instead of R2 ([#12](https://github.com/marctorrelles/crashyard/issues/12)) ([d46fe2d](https://github.com/marctorrelles/crashyard/commit/d46fe2ddd160688a6ac7117bc8f732ecbef7ba1d))
* **ingest:** stop keeping a raw copy of every envelope in R2 ([#13](https://github.com/marctorrelles/crashyard/issues/13)) ([ca28023](https://github.com/marctorrelles/crashyard/commit/ca28023f002bd97112a2625e4a24a694d899c527))

## [0.1.1](https://github.com/marctorrelles/crashyard/compare/v0.1.0...v0.1.1) (2026-11-04)


### Bug Fixes

* **symcache:** zstd 0.13.4 and zstd-safe 7.4, for RUSTSEC-2026-0391 and 0395 to 0406 ([87e674e](https://github.com/marctorrelles/crashyard/commit/87e674e3890d8050f062d54e58702cf440146c82))

## 0.1.0 (2026-11-04)

The first public release of crashyard.

crashyard is a crash, error and log reporter that runs on your own Cloudflare account. Your apps keep the official
Sentry SDKs and sentry-cli. Only the DSN changes.

- Issues, events, logs, performance, releases, uptime and cron monitors, status pages, dashboards and product analytics.
- Symbols and source maps for iPhone, Android, web and server apps.
- Alerts by Telegram, email, webhooks and push notifications.
- Agents such as Claude Code can read and triage it over MCP.

To get started, read [Deploying crashyard](https://github.com/marctorrelles/crashyard/blob/main/docs/deploying.md) or use
the Deploy to Cloudflare button in the README. To look around first, open the [live demo](https://demo.crashyard.dev).
