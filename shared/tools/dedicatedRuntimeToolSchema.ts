// SPDX-License-Identifier: MPL-2.0
import { model3dViewNames } from './model3dGeneration'
import { createMediaReadParameters } from './mediaRead'
import { createExtractKeyframesParameters, EXTRACT_KEYFRAMES_TOOL_NAME } from './extractKeyframes'
import { DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS as BUILTIN_TOOL_MODEL_DEFINITIONS } from './desktopBuiltinToolModelDefinitions'
import {
  createExecCommandJsonSchema,
  createWriteStdinJsonSchema,
} from '../commands/unifiedExecToolContract'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '../commands/runtimeCommandLimits'
import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'
import { canonicalizeExternalProviderToolInputSchema } from '../providers/providerToolProtocol'
import { DELIVER_ARTIFACT_TOOL_NAME } from '../chat/chatArtifactDelivery'
import {
  nativeImageOperations,
  GEMINI_IMAGE_ASPECT_RATIO_VALUES,
  GEMINI_IMAGE_SIZE_VALUES,
  GEMINI_IMAGE_THINKING_LEVEL_VALUES,
  GENERATE_IMAGE_TOOL_NAME,
  GIF_FRAME_COUNT,
  GIF_FRAME_DURATION_MS,
  IMAGE_OUTPUT_FORMAT_VALUES,
  MODALITY_PROVIDER_IDS,
  OPENAI_IMAGE_QUALITY_VALUES,
  TRANSCRIBE_MEDIA_TOOL_NAME,
  VOICE_PROVIDER_IDS,
} from '../contracts/modalityRouting'
import { BROWSER_TOOL_NAME, PRESENT_BROWSER_TOOL_NAME } from '../browser/browserTool'
import { isComputerUseToolName } from '../computer-use/computerUseTools'
import { DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE, type DedicatedRuntimeToolSchemaReference } from './dedicatedRuntimeToolSchemaReference'

export { DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE } from './dedicatedRuntimeToolSchemaReference'
export const DEDICATED_RUNTIME_TOOL_SCHEMA_GENERATOR_VERSION = '2026-07-07.dedicated-runtime-tool-schema-generator.v1' as const

export interface DedicatedRuntimeToolSchemaDefinition extends DedicatedRuntimeToolSchemaReference {
  createParameters: () => Record<string, unknown>
}

export function createDedicatedRuntimeToolParameters(entry: RuntimeCapabilityEntry): Record<string, unknown> {
  if (entry.kind === 'mcp.tool' && isRecord(entry.inputSchema)) {
    return canonicalizeExternalProviderToolInputSchema(entry.inputSchema)
  }
  if (entry.name === BROWSER_TOOL_NAME || entry.name === PRESENT_BROWSER_TOOL_NAME) {
    throw new Error('browser_tool_schema_requires_installed_plugin')
  }
  if (isComputerUseToolName(entry.name)) {
    throw new Error('computer_use_tool_schema_requires_installed_plugin')
  }
  return createDedicatedRuntimeToolParametersFromSchemaDefinition(
    resolveDedicatedRuntimeToolSchemaDefinition(entry.name),
  )
}

export function resolveDedicatedRuntimeToolSchemaDefinition(
  toolName: string,
): DedicatedRuntimeToolSchemaDefinition {
  return resolveDedicatedRuntimeToolSchemaDefinitionExact(toolName)
    ?? createOpenDedicatedRuntimeToolSchemaDefinition(toolName)
}

export function resolveDedicatedRuntimeToolSchemaDefinitionExact(
  toolName: string,
): DedicatedRuntimeToolSchemaDefinition | undefined {
  return DEDICATED_RUNTIME_TOOL_SCHEMA_DEFINITION_BY_NAME.get(toolName)
}

export function listDedicatedRuntimeToolSchemaDefinitions(): DedicatedRuntimeToolSchemaDefinition[] {
  return [...DEDICATED_RUNTIME_TOOL_SCHEMA_DEFINITION_BY_NAME.values()]
    .sort((left, right) => left.toolName.localeCompare(right.toolName))
}

export function createDedicatedRuntimeToolParametersFromSchemaDefinition(
  definition: DedicatedRuntimeToolSchemaDefinition,
): Record<string, unknown> {
  return definition.createParameters()
}

function modelReference() {
  return { type: 'string', minLength: 1, description: 'Optional one-call modelRef from access_tool_catalog query="@models" for this operation. Omit provider, channelId and model when using it. Omit all selectors for the configured default.' }
}

function deliveryPreference() {
  return {
    type: 'string', enum: ['auto', 'file_only'],
    description: 'auto delivers finished media once. file_only returns file metadata for reuse without a gallery card or automatic visual feedback. Use an explicit image read to inspect. Use deliver_artifact for a separately processed final file.',
  }
}

const DEDICATED_RUNTIME_TOOL_SCHEMA_DEFINITIONS = [
  defineDedicatedRuntimeToolSchema(DELIVER_ARTIFACT_TOOL_NAME, () => ({
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Finished local file path or http(s) URL.' },
      name: { type: 'string', description: 'Optional card title.' },
      durationSec: { type: 'number', minimum: 0 },
      posterPath: { type: 'string', description: 'Readable local cover image.' },
      markers: { type: 'array', items: { type: 'object', properties: { timeSec: { type: 'number', minimum: 0 }, label: { type: 'string', minLength: 1 } }, required: ['timeSec', 'label'], additionalProperties: false } },
    },
    required: ['path'],
    additionalProperties: false,
  })),
  defineDedicatedRuntimeToolSchema(GENERATE_IMAGE_TOOL_NAME, () => ({
    type: 'object',
    properties: {
      modelRef: modelReference(),
      delivery: deliveryPreference(),
      recoverStep: { type: 'string', description: 'Local only. pending lists unresolved steps, latest_pending restores the newest staged file, latest or stepId checks a specific result. Omit generation parameters. Never resubmit an unknown outcome.' },
      operation: { type: 'string', enum: [...nativeImageOperations], description: 'Only for explicit Nano Banana 3 native operations. upscale requires sourceImages and 2K/4K/8K, no text or aspectRatio. layer_decomposition requires one source and layerCount. SVG + PNG, layers and multiple upscales deliver one ZIP. Extract and select raster files before reusing them. Check actual dimensions and partial delivery in the receipt. Omit operation for ordinary generation or edits.' },
      layerCount: { type: 'integer', minimum: 3, maximum: 6, description: 'Total raster layers including the background.' },
      prompt: { type: 'string', description: 'Required for ordinary generation, editing and svg_layering. Optional layer directions for layer_decomposition.' },
      provider: { type: 'string', enum: [...MODALITY_PROVIDER_IDS], description: 'Use the requested image provider.' },
      consistentEdit: { type: 'boolean', description: 'Qwen Image 3.5 only. Pass the previous result in sourceImages to preserve unchanged areas across edits. Incompatible with a transparent background.' },
      channelId: { type: 'string', description: 'Exact configured generation channel for this call, e.g. a local service. Omit provider when using channelId.' },
      model: { type: 'string', description: 'Exact image model ID for this call. Pair a local ID with its channelId.' },
      seed: { type: 'integer', description: 'Optional seed for a registered local image service or Qwen Image 3.5 (0–2147483647).' },
      n: { type: 'integer', minimum: 1, description: 'Image count for a local Images service or an explicitly bound ComfyUI workflow. Multiple outputs use a single ZIP. Check files and partial before reusing.' },
      steps: { type: 'integer', minimum: 1, description: 'Optional local diffusion steps (num_inference_steps). Omit for model defaults.' },
      guidanceScale: { type: 'number', description: 'Optional guidance scale for a compatible local image model.' },
      negativePrompt: { type: 'string', description: 'Optional negative prompt for a compatible local image model.' },
      outputPath: { type: 'string', description: 'Optional workspace-relative output path (.zip for multi-file delivery) when writing a project asset; omit for conversational images (keeps Git clean and works in read-only mode).' },
      title: { type: 'string', description: 'Optional card title.' },
      sourceImages: { type: 'array', items: { type: 'string' }, description: 'Reference/source image paths (workspace path, previous generated relativePath, or current-session hongbaoshu://attachment/<id>) for edits or composition.' },
      markup: { type: 'string', description: 'Annotation PNG highlighting edit regions (local path or hongbaoshu://attachment/<id>; mutually exclusive with mask).' },
      mask: { type: 'string', description: 'OpenAI PNG alpha inpainting mask (local path or hongbaoshu://attachment/<id>; mutually exclusive with markup).' },
      outputFormat: { type: 'string', enum: [...IMAGE_OUTPUT_FORMAT_VALUES], description: 'Use gif for animation or svg for vector graphics on supported models. A known outputPath suffix implies the format and must match.' },
      frameCount: { type: 'integer', ...GIF_FRAME_COUNT, description: 'Optional number of animation frames for GIF output only.' },
      frameDurationMs: { type: 'integer', ...GIF_FRAME_DURATION_MS, description: 'Optional milliseconds per GIF frame. OpenAI rounds to 10 ms.' },
      quality: { type: 'string', enum: [...OPENAI_IMAGE_QUALITY_VALUES], description: 'OpenAI quality.' },
      size: { type: 'string', description: 'OpenAI, Qwen, Muse Image or local pixel size (e.g. "1024x1024", "auto").' },
      background: { type: 'string', enum: ['auto', 'transparent', 'opaque'], description: 'Background mode for OpenAI images, Gemini Nano Banana 3 or Qwen Image 3.5. Qwen transparent requests RGBA output and excludes consistentEdit.' },
      aspectRatio: { type: 'string', enum: [...GEMINI_IMAGE_ASPECT_RATIO_VALUES], description: 'Gemini aspect ratio.' },
      imageSize: { type: 'string', enum: [...GEMINI_IMAGE_SIZE_VALUES], description: 'Gemini resolution. Omit for the model default, or use 1K, 2K, 4K, or 8K (8K is supported by gemini-nano-banana-3; 0.5K is only supported by gemini-3.1-flash-image).' },
      thinkingLevel: { type: 'string', enum: [...GEMINI_IMAGE_THINKING_LEVEL_VALUES], description: 'Optional Gemini thinking level (omit for the model default, e.g. "medium" on gemini-nano-banana-3 and gemini-nano-banana-2.1, "minimal" on gemini-3.1-flash-image).' },
    },
    additionalProperties: false,
  })),
  defineDedicatedRuntimeToolSchema('generate_audio', () => ({
    type: 'object', required: ['kind', 'prompt'], additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: ['sfx', 'ambience', 'instrumental'], description: 'Use a kind supported by the selected audio model.' },
      prompt: { type: 'string', minLength: 1 },
      durationSec: { type: 'number', description: 'Positive target seconds. Check the model duration range and timing mode in @models.' },
      steps: { type: 'integer', minimum: 1, description: 'Local sampling steps when supported. Omit for model defaults.' },
      seed: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Local generation when supported.' },
      modelRef: modelReference(), channelId: { type: 'string' }, model: { type: 'string' },
      title: { type: 'string' }, saveToPath: { type: 'string', description: 'Workspace-relative .wav file.' },
      delivery: deliveryPreference(),
    },
  })),
  defineDedicatedRuntimeToolSchema('generate_3d', () => ({
    type: 'object', additionalProperties: false,
    properties: {
      modelRef: modelReference(),
      prompt: { type: 'string', description: 'Text to 3D only. Omit when using sourceImage.' },
      sourceImage: { type: 'string', description: 'Workspace PNG, JPEG or WebP, or the path returned by generate_image with file_only. Omit when using prompt.' },
      viewUrls: { type: 'object', additionalProperties: false, required: ['front'],
        description: 'Hy3D only. Use public HTTPS image URLs provided for this purpose, front and at least one other view. Do not upload files. Omit prompt and sourceImage.',
        properties: Object.fromEntries(model3dViewNames.map(name => [name, { type: 'string' }])) },
      mode: { type: 'string', enum: ['textured', 'geometry'] }, faceCount: { type: 'integer' },
      pbr: { type: 'boolean' }, textureResolution: { type: 'string', enum: ['2k', '4k', '8k'] },
      delivery: deliveryPreference(), title: { type: 'string' }, outputPath: { type: 'string', description: 'Optional workspace .glb file path.' },
      channelId: { type: 'string' }, model: { type: 'string' },
    },
  })),
  defineDedicatedRuntimeToolSchema('generate_video', () => ({
    type: 'object', required: ['prompt'], additionalProperties: false,
    properties: {
      modelRef: modelReference(),
      delivery: deliveryPreference(), title: { type: 'string' }, seed: { type: 'integer' }, fps: { type: 'number' },
      numFrames: { type: 'integer', minimum: 1, description: 'Frame count instead of durationSec on local vLLM-Omni or a bound ComfyUI workflow.' },
      steps: { type: 'integer', minimum: 1, description: 'Sampling steps on local vLLM-Omni or a bound ComfyUI workflow.' },
      guidanceScale: { type: 'number', description: 'CFG scale on local vLLM-Omni or a bound ComfyUI workflow.' },
      prompt: { type: 'string' }, negativePrompt: { type: 'string' }, provider: { type: 'string' }, channelId: { type: 'string' }, model: { type: 'string' },
      aspectRatio: { type: 'string' }, durationSec: { type: 'number' }, resolution: { type: 'string' }, generateAudio: { type: 'boolean' },
      firstFramePath: { type: 'string', description: 'First frame. For image inputs use workspace PNG, JPEG or WebP files or the path returned by generate_image with file_only.' },
      referenceVideoPaths: { type: 'array', items: { type: 'string' }, description: 'Local MP4 or MOV clips. Select a video-conditioned vLLM-Omni deployment for local input. Muse Video 2 requires 24 fps and @Video1, @Video2, etc.' },
      referenceAudioPaths: { type: 'array', items: { type: 'string' }, description: 'Muse Video 2 only. Local MP3, WAV, OGG, FLAC or M4A files, tagged @Audio1, @Audio2, etc.' },
      previousVideoPath: { type: 'string', description: 'Muse Video 2 only. Continue a local MP4 or MOV clip from its last frame. Use "the previous video" in the prompt.' },
      lastFramePath: { type: 'string' }, referenceImagePaths: { type: 'array', items: { type: 'string' } }, saveToPath: { type: 'string' },
    },
  })),
  defineDedicatedRuntimeToolSchema('live_watch', () => ({
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { type: 'string', enum: ['start', 'status', 'read', 'stop'] },
      observer: { type: 'string', enum: ['auto', 'routed'], description: 'auto reuses a covering call, else opens a Live route. routed requests a separate paid observer if authorized. Reusing shared frames requires exact target and no audio.' },
      after_report: { type: 'integer', minimum: 0, description: 'Read new reports since the prior report_count, even mid-clip.' },
      delivery: { type: 'string', enum: ['collect', 'notify'], description: 'Omit to block. collect runs silently, read before replacing. notify queues a condition hit only.' },
      watch_id: { type: 'string', description: 'Required on read. From collect in this session.' },
      include_frame: { type: 'boolean', description: 'For review on read, request a nearby frame, timing may differ. Defaults on for blocking start only.' },
      mode: { type: 'string', enum: ['watch_condition', 'observe_clip'], description: 'Default watch_condition for one hit. observe_clip samples changes without recording.' },
      duration_seconds: { type: 'integer', minimum: 1, description: 'Only for observe_clip, required. Starts at first frame.' },
      condition: { type: 'string', minLength: 1, description: 'Required on start. Specify visible changes or events to report.' },
      window_id: { type: 'string', description: 'Start needs one window_id, monitor_id or tab_id.' },
      monitor_id: { type: 'string', description: 'Previously shared monitor handle.' },
      tab_id: { type: 'string', description: 'Browser tab owned by this session.' },
      wait: { type: 'boolean', description: 'On read, true waits for completion. Default reads now. Legacy start false notifies with frame.' },
      audio: { type: 'string', enum: ['none', 'process', 'system_exclude_hbs'], description: 'Default none. Only for requested sound. process needs window_id.' },
    },
  })),
  defineDedicatedRuntimeToolSchema('media_read', createMediaReadParameters),
  defineDedicatedRuntimeToolSchema(EXTRACT_KEYFRAMES_TOOL_NAME, createExtractKeyframesParameters),
  defineDedicatedRuntimeToolSchema(TRANSCRIBE_MEDIA_TOOL_NAME, () => ({
    type: 'object',
    properties: {
      modelRef: modelReference(),
      path: { type: 'string', minLength: 1, description: 'Workspace-relative audio/video path or current-session hongbaoshu://attachment/<id> (wav, mp3, m4a, aac, ogg, opus, flac, webm, mp4, mov).' },
      channelId: { type: 'string' }, timestamps: { type: 'string', enum: ['none','segment','word'] },
      provider: { type: 'string', enum: VOICE_PROVIDER_IDS.filter(id => id !== 'minimax'), description: 'Optional speech recognition provider.' },
      model: { type: 'string', description: 'Optional STT model ID.' },
      language: { type: 'string', description: 'Optional language hint (e.g. "zh-CN", "en-US").' },
      prompt: { type: 'string', description: 'Optional vocabulary/domain terms hint.' },
      saveToPath: { type: 'string', description: 'Optional workspace-relative path to save transcript.' },
    },
    required: ['path'],
    additionalProperties: false,
  })),
  ...Object.entries(BUILTIN_TOOL_MODEL_DEFINITIONS).map(([name, definition]) => (
    defineDedicatedRuntimeToolSchema(name, definition.createParameters)
  )),

  defineDedicatedRuntimeToolSchema('create_destructive_action_candidate', () => ({
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace-relative exact file or directory path to dry-run as a destructive action candidate. This tool only observes metadata and stores a candidateRef; it does not delete, move, write, or approve execution.',
          },
          destinationPath: {
            type: 'string',
            description: 'Optional workspace-relative exact destination path for a file move dry-run candidate. This tool only observes source and destination metadata and stores a candidateRef; it does not move, rename, delete, overwrite, or approve execution.',
          },
          glob: {
            type: 'string',
            description: 'Optional simple workspace-relative filename glob such as "logs/*.tmp". Only a controlled includedTargets set is recorded; broad recursive globs are not supported.',
          },
          cleanupIntent: {
            type: 'string',
            description: 'Brief reason for the candidate, for example "remove stale temporary logs". Do not include file contents or secrets.',
          },
        },
        additionalProperties: false,
      })),
  defineDedicatedRuntimeToolSchema('inspect_destructive_action_coverage', () => ({
        type: 'object',
        properties: {
          toolName: {
            type: 'string',
            enum: ['file_write', 'file_edit', 'file_delete', 'file_move'],
            description: 'The proposed filesystem tool to inspect before executing. This is read-only and returns structural path/candidate coverage; it does not create a candidate or run the action.',
          },
          path: {
            type: 'string',
            description: 'Workspace-relative exact file/directory path to inspect for file_write/file_edit.',
          },
          glob: {
            type: 'string',
            description: 'Simple workspace-relative glob to inspect as a proposed destructive target, for example "logs/*.tmp".',
          },
          deleteSourceAfterCopy: {
            type: 'boolean',
            description: 'Set true when the proposed file_write would delete/remove a source after copying.',
          },
        },
        required: ['toolName'],
        additionalProperties: false,
      })),

  defineDedicatedRuntimeToolSchema('run_command', createExecCommandJsonSchema),
  defineDedicatedRuntimeToolSchema('task_output', createWriteStdinJsonSchema),
  defineDedicatedRuntimeToolSchema('command_status', () => ({
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Optional opaque task handle returned by run_command. Defaults to the most recent active command in this session.',
          },
          wait_ms: {
            type: 'integer',
            minimum: 0,
            maximum: RUNTIME_COMMAND_MAX_TIMEOUT_MS,
            description: 'Optional maximum wait in milliseconds. Zero or omission returns the current status immediately.',
          },
          after_offset: {
            type: 'integer',
            minimum: 0,
            description: 'Optional output cursor returned by the previous status call. Use it to request only fresh output.',
          },
          extend_timeout_ms: {
            type: 'integer',
            minimum: 1,
            maximum: RUNTIME_COMMAND_MAX_TIMEOUT_MS,
            description: 'Optional timeout budget to add in milliseconds. Omission never extends the command.',
          },
        },
        required: [],
        additionalProperties: false,
      })),
]

const DEDICATED_RUNTIME_TOOL_SCHEMA_DEFINITION_BY_NAME = new Map(
  DEDICATED_RUNTIME_TOOL_SCHEMA_DEFINITIONS.map((definition) => [definition.toolName, definition]),
)

function defineDedicatedRuntimeToolSchema(
  toolName: string,
  createParameters: () => Record<string, unknown>,
): DedicatedRuntimeToolSchemaDefinition {
  return {
    toolName,
    schemaSource: DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE,
    createParameters,
  }
}

function createOpenDedicatedRuntimeToolSchemaDefinition(toolName: string): DedicatedRuntimeToolSchemaDefinition {
  return defineDedicatedRuntimeToolSchema(toolName, () => ({
        type: 'object',
        properties: {},
        additionalProperties: true,
      }))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
