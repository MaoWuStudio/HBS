// SPDX-License-Identifier: MPL-2.0
export const BROWSER_TOOL_NAME = 'browser'
export const BROWSER_TOOL_DESCRIPTION = 'Control the conversation browser using the installed browser-control plugin.'
export const PRESENT_BROWSER_TOOL_NAME = 'present_browser'
export const PRESENT_BROWSER_TOOL_DESCRIPTION = 'Reference or show an existing browser page without navigating it or changing execution authority.'

export interface BrowserToolDefinition { name: string; description: string; parameters: Record<string, unknown> }
