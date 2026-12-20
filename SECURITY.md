# Security and privacy

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/Danielvandervelden/dolang/security/advisories/new).
Include the affected version, platform, impact and minimal steps using
synthetic data. Keep sensitive details out of public issues and pull requests.
Omit credentials, private code, personal paths and real task records.

## What installation changes

Installing the npm package makes the `do-lang-install` command available.
Running that command explicitly installs both assistant runtimes in your home
directory. It manages the entire `~/.claude/commands/do/` and
`~/.codex/skills/do/` trees, including scripts and vendored dependencies.
It also manages individual Claude agents under `~/.claude/agents/`, Codex
agents under `~/.codex/agents/` and discovery wrappers under
`~/.codex/skills/do-*/`.

The installer uses a lock and temporary staging and backup paths. It verifies
existing ownership and hashes, preserves unrelated shared files, and writes
`~/.do/install-manifest.json` last. If it refuses a change, inspect the
reported paths and preserve unrecognized files. Keep the manifest intact.
The installer assumes a trusted local user and Node.js process.

## What a model can see

The coordinating assistant sees your request and the material it reads.
Managed role prompts can include workspace paths, repository instructions,
the task and plan, explicitly configured project documents, source changes,
review findings and verification evidence. The provider runner sends the
prompt to the selected provider CLI on standard input. Agents can also read
files and command output within their permissions.

Review the provider and its data handling policy before using it with private
material. Limit configured context to documents you can share. Keep secrets
out of prompts, configuration, task artifacts, diffs and test output.

## Optional admin feedback

Feedback is off by default. Enabling it in the global user configuration
allows the coordinator to propose recording observed do-lang issues in a
local private inbox. **Preparing a proposal shows the coordinator the entire
local inbox backlog, including active and archived items, before you approve
any write.** Consider what the coordinating model may see before opting in.

Redact sensitive details before proposing an incident. Review its source,
time, workflow step, version, impact, classification, destination and action.
Saving requires explicit approval of the exact proposal and digest. Feedback
does not automatically publish an issue or send background telemetry.

The physical Git common directory pin binds the inbox to one repository and
its linked worktrees. The CLI checks configured and Git-resolved origin fetch
and push URLs against the public do-lang repository. These local checks cannot
establish repository visibility. They cannot detect SSH host aliases or a
deliberately pinned fork with different URLs. Verify the inbox yourself
before copying its pin. Leave feedback disabled if you cannot trust it.

## Reviewing pull requests

On every pull request, a human must review any changes to GitHub Actions
workflows and `.gitleaks.toml`. Check action commits, download checksums,
permissions and the scope of any scanner exception. A passing scan alone
cannot establish that a change to the scan itself is safe.
