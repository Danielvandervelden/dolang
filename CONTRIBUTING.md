# Contributing to do-lang

do-lang is tailored to my own workflow and shared mainly as inspiration (see
[About this project](README.md#about-this-project)).
[Issues](https://github.com/Danielvandervelden/dolang/issues) and suggestions
are welcome; I'll pick up changes that also improve or fix something in my own
flow. For a bug, describe the expected result, what happened, and the smallest
synthetic example that reproduces it. For a change, discuss the problem and
approach in an issue before opening a pull request. Report suspected
vulnerabilities [privately](SECURITY.md).

## Set up a checkout

Start a topic branch from the latest `main`. Use Git, npm and Node.js 18 or
newer. CI uses Node.js 24 on macOS and Linux. Run these commands from the
repository root.

```bash
npm ci --ignore-scripts
npm test
npm run build:check
git diff --check
```

During development, run the affected tests directly, for example
`node --test skills/scripts/__tests__/admin-feedback.test.cjs`. Include the
behavior you checked and any remaining limitations in the pull request.
For shared skill changes, check both Claude and Codex expansions. See
[AGENTS.md](AGENTS.md) for the runtime contracts and skill evaluation process.

The package tests exercise a real tarball and the explicit installer in
disposable homes. Keep test homes, npm prefixes, caches and consumers isolated.
Never install a development checkout over a live assistant runtime.

## Keep examples synthetic

Build fixtures from scratch in temporary directories. Never include client or
employer names, ticket keys, personal paths, real task records or secrets in
commits, fixtures, tests, issues or pull requests. Check logs, screenshots and
diffs before sharing them. Keep local `.do/` data out of Git.

To check the candidate files, run
`gitleaks dir . --config .gitleaks.toml --redact=100` on a clean source copy.
Use synthetic values and keep any reviewed exception specific to its rule,
file and exact fake value. Changes to CI or the scanner configuration require
human review on every pull request.

## Runtime dependencies

The installer copies the reviewed runtime files from
`vendor/runtime-dependencies/` into each assistant's scripts directory.
Keep the vendored versions aligned with `package-lock.json`. When changing a
dependency, review its transitive dependencies, retain manifests and licenses,
and update the installer inventory and package tests together. Compare a real
tarball with the expected paths and bytes before changing the pinned list hash.

## Upgrading with optional feedback enabled

Add `admin_feedback.inbox_git_common_dir` to your global `~/.do/config.json`
when upgrading. In the trusted private inbox worktree, run
`node ~/.codex/skills/do/scripts/backlog.cjs root` or
`node ~/.claude/commands/do/scripts/backlog.cjs root` and copy the returned
`authority.git_common_dir` exactly. Without the pin, feedback is unavailable.
See the [setup example](README.md#optional-feedback-about-observed-do-lang-issues)
and [privacy limits](SECURITY.md) before opting in.
