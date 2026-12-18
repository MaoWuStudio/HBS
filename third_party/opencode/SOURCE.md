# OpenCode patch grammar

The [OpenCode v2.5.1 grammar](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/tool/patch-grammar.txt)
and the [OpenAI Codex grammar](https://github.com/openai/codex/blob/36650394c5b38c2990ccf2a3457165ca3e9d9726/codex-rs/core/assets/tools/apply_patch.lark)
have the same productions at these comparison revisions.

In `electron/services/providers/openai-responses/apply-patch-tool.ts`,
HBS embeds the grammar as a TypeScript string and requires an update hunk
to include a move, a change or both. The two references allow both to be
absent. The common text cannot identify a unique original source.

Keep the [OpenCode MIT copyright and license](LICENSE) and the
[Codex license and notices](../openai-codex/SOURCE.md) with the grammar.
The MPL-2.0 grant applies to HBS contributions.
