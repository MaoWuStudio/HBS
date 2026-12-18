// SPDX-License-Identifier: MPL-2.0
import type { ResolvedAgentAssetAssemblySnapshot } from '../assets/assetContracts'

export interface AgentConfigSummary {
  id?: string;
  name?: string;
  role?: string;
  model?: string;
  backendType?: string;
  apiProvider?: string | null;
  systemPrompt?: string;
  tools?: Record<string, boolean>;
  permittedTools?: string[];
  toolPreset?: string;
  toolPresetRefs?: string[];
  promptModuleRefs?: string[];
  skillRefs?: string[];
  mcpRefs?: string[];
  knowledgeRefs?: string[];
  mcpServers?: string[];
  assetAssembly?: ResolvedAgentAssetAssemblySnapshot;
}
