# models.dev model metadata

HongBaoShu includes a generated metadata snapshot derived from the public
models.dev catalog for offline model discovery and budgeting.

- Upstream: https://github.com/anomalyco/models.dev
- Catalog API: https://models.dev/api.json
- License: MIT (see `LICENSE`)
- Local generator: `scripts/update-maintained-model-catalog-snapshot.mjs`

Run `npm run update:model-catalog-snapshot` to refresh from the public API and
`npm run check:model-catalog-snapshot` for an offline integrity check. When
generating from `--input`, also provide the source observation time through
`--observed-at` (and the original `--etag` when available).

The snapshot includes provider and model IDs, context and output limits, version
identifiers, modalities and basic reasoning, tool and structured output flags.
These hints supplement provider metadata and do not establish account access.
