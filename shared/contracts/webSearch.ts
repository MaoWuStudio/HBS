// SPDX-License-Identifier: MPL-2.0
import type { WebSearchExecutionPreference } from '../tools/toolExecutionPlan'

export type WebSearchProviderId =
  | 'disabled'
  | 'deepseek'
  | 'brave'
  | 'tavily'
  | 'exa'
  | 'serper'
  | 'bing'
  | 'mock';

export type WebSearchProviderStatus = 'disabled' | 'enabled';

/** Public service metadata also owns the fixed addresses used by Host adapters. Retired records remain readable. */
export const WEB_SEARCH_SERVICES = {
  disabled: { displayName: 'Disabled Web Search', visibility: 'disabled' },
  deepseek: { displayName: 'DeepSeek Search', visibility: 'standard', endpoint: 'https://api.deepseek.com/v1/tools/search' },
  brave: { displayName: 'Brave Search', visibility: 'standard', endpoint: 'https://api.search.brave.com/res/v1/web/search' },
  tavily: { displayName: 'Tavily Search', visibility: 'standard', endpoint: 'https://api.tavily.com/search' },
  exa: { displayName: 'Exa Search', visibility: 'standard', endpoint: 'https://api.exa.ai/search' },
  serper: { displayName: 'Serper Search', visibility: 'standard', endpoint: 'https://google.serper.dev/search' },
  bing: { displayName: 'Bing Search', visibility: 'retired' },
  mock: { displayName: 'Mock Search', visibility: 'test' },
} as const satisfies Record<WebSearchProviderId, { displayName: string; visibility: string; endpoint?: string }>;

export function isStandardWebSearchProvider(id: WebSearchProviderId): boolean {
  return WEB_SEARCH_SERVICES[id].visibility === 'standard';
}

export interface WebSearchConnectionTestRequest {
  /** Omit to test the active service. A named test never changes the saved selection. */
  providerId?: WebSearchProviderId;
}

export function parseWebSearchConnectionTestRequest(input: unknown): WebSearchConnectionTestRequest {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => key !== 'providerId')) throw new Error('web_search_connection_test_invalid');
  const providerId = (input as Record<string, unknown>).providerId;
  if (providerId === undefined) return {};
  if (typeof providerId !== 'string' || !['disabled', 'deepseek', 'brave', 'tavily', 'exa', 'serper'].includes(providerId)) {
    throw new Error('web_search_provider_invalid');
  }
  return { providerId: providerId as WebSearchProviderId };
}

export interface WebSearchProviderSettingsDto {
  providerId: WebSearchProviderId;
  displayName: string;
  status: WebSearchProviderStatus;
  /** This exact provider's saved settings could not be used. Other providers are independent. */
  configurationIssue?: string;
  /** Effective credential availability (including eligible first-party channel key reuse). Null means store unavailable. */
  hasApiKey: boolean | null;
  /** Whether a dedicated secret:web-search:<provider>:* key is saved in the web-search secret store. */
  hasDedicatedApiKey?: boolean | null;
  /** True when no dedicated web-search key is saved and an official channel API key is reused. */
  reusesChannelApiKey?: boolean;
  /** Whether this Host has an actual search adapter; saved configuration alone does not establish availability. */
  runtimeAvailable?: boolean;
  /** Effective fixed request URL; never a persisted override or credential-bearing URL. */
  endpoint?: string;
  endpointHost?: string;
  region?: string;
  maxResults: number;
  audit: {
    logProviderId: boolean;
    logResultCount: boolean;
    logQueryText: boolean;
  };
}

export interface WebSearchSettingsDto {
  activeProviderId: WebSearchProviderId;
  providers: WebSearchProviderSettingsDto[];
  /** 联网搜索由谁执行：供应商托管、自备服务、自动或关闭。 */
  execution: WebSearchExecutionPreference;
  /** Unknown stored preferences use a compatibility fallback; the raw value stays Host-owned. */
  executionCompatibility?: 'recognized' | 'unrecognized';
}

export type WebSearchConnectionTestCategory =
  | 'ok'
  | 'disabled'
  | 'missing_key'
  | 'auth'
  | 'quota'
  | 'rate_limited'
  | 'network'
  | 'unavailable'
  | 'malformed'
  | 'blocked'
  | 'failed';

export interface WebSearchConnectionTestDto {
  status: 'completed' | 'blocked' | 'failed' | 'disabled';
  category: WebSearchConnectionTestCategory;
  reasonCode: string;
  safeSummary: string;
  providerId?: WebSearchProviderId;
  providerDisplayName?: string;
  resultCount?: number;
  durationMs: number;
  testedAt: string;
}

export interface WebSearchProviderSettingsUpdatePayload {
  providerId: WebSearchProviderId;
  status?: WebSearchProviderStatus;
  apiKey?: string | null;
  clearApiKey?: boolean;
  endpoint?: string | null;
  region?: string | null;
  maxResults?: number | null;
}

export interface WebSearchSettingsUpdatePayload {
  activeProviderId?: WebSearchProviderId;
  providers?: WebSearchProviderSettingsUpdatePayload[];
  execution?: WebSearchExecutionPreference;
}
