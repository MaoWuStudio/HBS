# OpenAI Codex source attribution

## License and scope

OpenAI Codex material retains the [Apache-2.0 license](LICENSE) and
[upstream notice](NOTICE). HBS changes are offered under MPL-2.0. In files
with a combined SPDX expression, each license applies to its respective material.

## Network proxy

The network-proxy integration from OpenAI Codex stable tag
`rust-v0.148.0` / commit `3ba0f711642a888aec92a611a3f3b2211157ff89` was retired
on 2026-09-29. HBS no longer links that crate or ships its proxy helper.
The attribution below remains applicable to retained shell-policy adaptations.

Upstream source: <https://github.com/openai/codex>

The accompanying `LICENSE` and `NOTICE` reproduce the text of that pinned
upstream revision with whitespace normalized. They are packaged under
`third-party/openai-codex/`.

## Shell command policy parsing

HBS adapted Bash policy checks in
`electron/services/tools/permissions/bash-ast-parser.ts` from
[`codex-rs/shell-command/src/bash.rs`](https://github.com/openai/codex/blob/3ba0f711642a888aec92a611a3f3b2211157ff89/codex-rs/shell-command/src/bash.rs)
at that stable commit. On 2026-09-29, HBS adapted dynamic-word checks from
`4216123b3df55c7f59323e9d57055e1c8dc4dbba` and removed incomplete heredoc prefix
lowering following `4b450d2f1b21e4e7d0baa0674f947b4ec6a02f14`.
That reference revision records `tree-sitter` 0.25.10 and
`tree-sitter-bash` 0.25.1. HBS retains that Bash grammar and uses the stable
`web-tree-sitter` 0.27.2 runtime, validated through the existing command-rule
and dangerous-command parsing tests. Both JavaScript packages are pinned
exactly in `package.json` so the runtime and grammar do not drift independently.

## Windows token and approval maintenance

The token default DACL and Windows AccessCheck regression in
`native/runtime-command-broker/src/windows_sandbox/process_token.rs` adapt
`codex-rs/windows-sandbox-rs/src/token.rs` and `token_tests.rs` from
`c6ad6f33eb1fba74f8aab266465b91249fe4ef3f`. Complete Guardian actions follow
`9c4879f3a5bfdc7fb5401b7d3ebcdc9a77c27aa2`; password-expiry recovery follows the
problem and recovery principles of `51c30ad800a16502dc18ac0019af253670cb9c64`
through HBS's existing owned-account refresh path. These commits are included in
the upstream reference revision `rust-v0.157.1` /
`36650394c5b38c2990ccf2a3457165ca3e9d9726`; HBS does not adopt that entire runtime.

## Retained prompt text and implementation source records

The following table makes the source correspondence explicit. Unless specified
otherwise, the verified comparison baseline is the stable commit
`3ba0f711642a888aec92a611a3f3b2211157ff89`. A comparison baseline is not a claim
that every line was first imported at that exact revision, or that every common
API name or protocol constant is protected upstream expression.

| HBS repository path | Upstream repository path at the baseline | Scope |
| --- | --- | --- |
| `electron/services/tools/permissions/approval-reviewer-prompt.ts` and its test | `codex-rs/core/src/guardian/policy_template.md`, `policy.md`, `prompt.rs` | Chinese HBS adaptation since 2026-11-04: reorganized risk/authorization policy, request-specific Host environment, and existing JSON contract. Earlier revisions retained the verbatim assets and hash-pinned tests; those source records and Apache notices remain applicable. |
| `electron/services/tools/permissions/powershell-ast-parser.ts` | `codex-rs/shell-command/src/command_safety/powershell_parser.ps1` | HBS embeds and modifies the PowerShell parsing script, including explicit module loading and process management. |
| `native/runtime-command-broker/build.rs` | `codex-rs/windows-sandbox-rs/build.rs` | Setup executable manifest build logic adapted to the HBS executable. |
| `native/runtime-command-broker/src/windows_sandbox/setup_wfp.rs` | `codex-rs/windows-sandbox-rs/src/wfp.rs` | Windows filtering setup correspondence; HBS owns its GUIDs, transaction/readback and lifecycle. |
| `native/runtime-command-broker/src/windows_sandbox/broker_contract.rs` | `codex-rs/windows-sandbox-rs/src/setup.rs` | HBS integrates loopback URL and proxy port parsing into its broker policy and execution evidence. |
| `native/runtime-command-broker/src/windows_sandbox/conpty.rs` | `codex-rs/utils/pty/src/windows_input.rs` | Terminal Enter/LF normalization correspondence. |
| `native/runtime-command-broker/src/windows_sandbox/acl_root_protection.rs` | `codex-rs/windows-sandbox-rs/src/setup.rs` | Profile path/exclusion conventions and related enumeration; HBS owns its state directories and permission setup. |

The Win32 desktop access flags in
`native/runtime-command-broker/src/windows_sandbox/process.rs` and the
local group API setup in `native/runtime-command-broker/src/windows_sandbox/setup_accounts.rs`
also have counterparts in `codex-rs/windows-sandbox-rs/src/desktop.rs`
and `winutil.rs` respectively. Shared API constants and structure layouts
alone do not establish source derivation.

## Patch grammar

The grammar in `electron/services/providers/openai-responses/apply-patch-tool.ts`
corresponds to [apply_patch.lark at rust-v0.157.1](https://github.com/openai/codex/blob/36650394c5b38c2990ccf2a3457165ca3e9d9726/codex-rs/core/assets/tools/apply_patch.lark).
HBS embeds it in a TypeScript tool definition and requires an update hunk to
include a move or a change. [OpenCode](../opencode/SOURCE.md) has the same
reference grammar. Both sets of notices are retained because the text
alone cannot distinguish the source.

## Compaction guidance

Earlier compaction defaults in `packages/harness-core/src/modelCompactor.ts`
retained text from commit `5c0e42161ee26af222eb3e9853f9c898706b375b`,
`codex-rs/prompts/templates/compact/prompt.md`. On 2026-11-04 HBS rewrote its
continuation guidance in Chinese around current task state, scoped user
corrections, observed outcomes and resumable references. The standalone Core
package retains its `third_party/openai-codex/` LICENSE, NOTICE and SOURCE record.
The rewrite does not erase prior source history or applicable Apache-2.0
attribution; HBS-authored changes have the separately described MPL scope.

## SSH dependency and manifest-test rewrite history

Earlier HBS versions of
`native/runtime-command-broker/src/windows_sandbox/ssh_config_dependencies.rs`
and `native/runtime-command-broker/tests/setup_helper_manifest.rs` closely
corresponded to the stable baseline's `codex-rs/windows-sandbox-rs/src/ssh_config_dependencies.rs`
and `codex-rs/windows-sandbox-rs/tests/helper_manifest.rs`. HBS rewrote both files on
2026-11-04 against the dependency-discovery and embedded-manifest test
contracts. The upstream attribution remains applicable to earlier material.
