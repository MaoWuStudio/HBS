# ZCode MCP Apps source correspondence

Portions of the metadata readers and permission mapping in
`shared/extensions/mcpApps.ts` correspond to ZCode v3.18.2,
revision `fec975905a2abd4c07e35c40d51fa097a2258ec9`.

- [toolMeta.ts](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/shared/src/mcp-apps/toolMeta.ts) covers tool and resource metadata, including the ordering of current and legacy CSP fields.
- [contract.ts](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/shared/src/mcp-apps/contract.ts) covers the permission mapping and iframe allow list.

HBS combines these interfaces and readers in one module, filters origins,
omits empty origin lists and freezes the resulting CSP object and arrays.
The comparison identifies corresponding code. The original route by which
the implementations came to share these details is unconfirmed.

The [Apache-2.0 license](LICENSE) and [applicable ZCode notice](NOTICE)
accompany this record. The complete [upstream notice](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/NOTICE.md)
also describes ZCode-specific operations and data handling.
The MPL-2.0 grant for HBS contributions preserves applicable upstream rights.
