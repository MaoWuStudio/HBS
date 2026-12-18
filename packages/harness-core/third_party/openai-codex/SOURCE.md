# Codex compaction prompt attribution

Earlier defaults in `src/modelCompactor.ts` retained verbatim handoff text from
OpenAI Codex commit `5c0e42161ee26af222eb3e9853f9c898706b375b`:

<https://github.com/openai/codex/blob/5c0e42161ee26af222eb3e9853f9c898706b375b/codex-rs/prompts/templates/compact/prompt.md>

On 2026-11-04 HBS rewrote the guidance in Chinese around task continuation,
effective user instructions, observed outcomes and resumable references. The
length advice and quoted-summary wrapper were localized without changing the
checkpoint or original-transcript contracts. This is not a clean-room claim.

The HBS adapter and surrounding runtime are separate changes. The retained
upstream material is Apache-2.0, not exclusively HBS-authored material. The
upstream LICENSE and NOTICE are retained next to this file. The HBS-authored
adaptation and surrounding runtime are offered under MPL-2.0; that grant does
not remove the retained upstream material's license or notices.
