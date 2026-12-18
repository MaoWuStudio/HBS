// SPDX-License-Identifier: MPL-2.0
/** SEP-2243 declarations, evaluated only for the negotiated modern HTTP path. */
export interface McpToolHeader {
  path: string[]
  name: string
  type: 'string' | 'integer' | 'number' | 'boolean'
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function readMcpToolHeaders(schema: unknown): McpToolHeader[] {
  const declarations: McpToolHeader[] = []
  const names = new Set<string>()
  const visit = (value: unknown, path: string[], reachable: boolean) => {
    if (!record(value)) return
    if (Object.hasOwn(value, 'x-mcp-header')) {
      const name = value['x-mcp-header']
      const type = value.type
      if (
        !reachable
        || path.length === 0
        || typeof name !== 'string'
        || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)
        || names.has(name.toLowerCase())
        || typeof type !== 'string'
        || !['string', 'integer', 'number', 'boolean'].includes(type)
      ) {
        throw new Error('mcp_tool_header_declaration_invalid')
      }
      names.add(name.toLowerCase())
      declarations.push({ name: `Mcp-Param-${name}`, path, type: type as McpToolHeader['type'] })
    }
    // Traverse schema-bearing keywords only: annotations/default/example data
    // can contain arbitrary objects without becoming nested schema declarations.
    for (const [keyword, child] of Object.entries(value)) {
      if (['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(keyword) && record(child)) {
        for (const [name, nested] of Object.entries(child)) visit(nested, [...path, name], reachable && keyword === 'properties')
      } else if (['allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(keyword) && Array.isArray(child)) {
        for (const nested of child) visit(nested, path, false)
      } else if (['items', 'additionalItems', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'contentSchema'].includes(keyword)) {
        visit(child, path, false)
      }
    }
  }
  visit(schema, [], true)
  return declarations
}

export function mcpToolRequestHeaders(declarations: readonly McpToolHeader[], args: unknown): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const declaration of declarations) {
    let value: unknown = args
    for (const key of declaration.path) value = record(value) && Object.hasOwn(value, key) ? value[key] : undefined
    if (value === undefined || value === null) continue
    // Invalid argument types remain the server's input-validation decision;
    // like the SDK, omit values that cannot be represented as a primitive.
    const validNumber = typeof value === 'number' && (Number.isSafeInteger(value)
      || (declaration.type === 'number' && Number.isFinite(value) && !Number.isInteger(value)))
    if (typeof value !== 'string' && typeof value !== 'boolean' && !validNumber) continue
    const plain = String(value)
    // The sentinel itself and empty strings are Base64-encoded per MCP 2026-07-28.
    headers[declaration.name] = /^[\x09\x20-\x7e]+$/u.test(plain) && plain.trim() === plain && !(plain.startsWith('=?base64?') && plain.endsWith('?='))
      ? plain
      : `=?base64?${Buffer.from(plain, 'utf8').toString('base64')}?=`
  }
  return headers
}
