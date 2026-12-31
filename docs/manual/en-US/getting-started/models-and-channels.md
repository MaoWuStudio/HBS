# Models and channels

Configure model providers under **Agent → Models and providers**, or ask the assistant via `configure_provider` to add/edit channels, import credentials, fetch model catalogs, test connectivity, or start subscription logins under the active approval policy. Secrets are stored locally in the Host credential store and can be submitted through the secure input or imported from a named environment variable, an approved file, browser download records, or webpage credential fields without pasting plaintext keys in chat. Specify whether model changes target the current conversation or channel default; conversation changes take effect on the next turn, and logins or connectivity checks never replay business requests.

## Add an API channel

1. Choose a provider and check the prefilled address. For a custom channel, enter the address supplied by the gateway, or click **Import configuration** to parse clipboard text or a local `.txt`/`.json`/`.toml`/`.env` file (`.env` key-value lines, literal `curl` requests, JSON/TOML `model_providers` blocks, or `ccswitch://v1/import` links—parsed locally without reading system environment variables or running commands).
2. Add a key under **Credentials**, then return to **Connection** to test it. Failed checks classify endpoint, missing-field, auth, balance, permission, rate-limit, model, path, DNS, TLS, connection-refused, network, upstream, tool-compatibility, and catalog issues with direct actions such as **Check credentials** or **Check endpoint**. Once connected, click **Choose a model**, select the models you want and save; if the provider has no model list, add the exact model ID under **Models**.
3. Check the automatic selection under **Connection → API protocol** or select the protocol your provider requires. To override it for one model, open **Models**. If you already have exceptions, **Protocol overrides** takes you there. Keep the model ID your gateway expects.

### Set up Google Cloud Vertex AI

1. Enable the Vertex AI API in the target Google Cloud project and check that it has a billing account. Verify that the service account has [IAM permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/aiplatform) to call models in this project, for example through `roles/aiplatform.user`.
2. Under **Credentials**, enter a Cloud API key bound to the service account or choose **Import service account JSON**. If the endpoint is blank, importing JSON fills in the `global` endpoint using `project_id`.
3. Check the project ID and region under **Connection**. If you see a summary, use the pencil to view or edit the full URL. Esc cancels the edit. The copy button always copies the full URL. For multiple identities, check each **Project endpoint** too. Changing projects can change who pays. Compare the old and new project IDs before saving. Check Google Cloud Billing for charges and credits.

Check model availability before choosing a region. For the EU multi-region, use `https://aiplatform.eu.rep.googleapis.com/v1/projects/PROJECT_ID/locations/eu/endpoints/openapi` with your project ID. For the US multi-region, replace both instances of `eu` with `us`. HBS keeps the selected region.

For [Gemini Transcribe 1](https://docs.cloud.google.com/gemini/platform/models/gemini/transcribe-1) audio transcription or live dictation, set the credential's project endpoint to the `us` or `eu` multi-region. Both models exclude `global` and single regions such as `us-central1`. The `gemini-transcribe-live-1` model returns only transcripts. Choose a conversational model for voice calls.

If a connection test reports an authentication error, choose **Check credentials**. For an invalid project, choose **Check endpoint**. After correcting the issue, choose **Retry connection**. You can copy other errors for troubleshooting.

## Context in the model picker

Open the model picker in the composer and choose **Context**. Only available options appear. Window and cache settings save independently and take effect on the next turn.

- **Window limit** applies to the current model on this channel across conversations. **Default** follows the model’s default window. **Max** follows its maximum, even if the two match today. Choose **Custom**, enter a token count, then press Enter to apply or Esc to cancel. If the maximum is unknown, only Default and Custom appear. Use **Refresh model details** at the top right to update the catalog.
- The **Cache writes** setting applies only to this conversation, in both the main and side views. **Use channel setting** follows future changes to the channel default. Choosing the same duration explicitly keeps it fixed.

**Next input limit** accounts for reserved space. If the conversation has a lower budget, HBS also shows the model’s available capacity. **Automatic compaction** shows the trigger or indicates that compaction is off. Hover over or focus a value for an exact count. Open the ring beside the composer to see current usage.

## Capability routing in the model picker

Automatic voice, image and video routes use enabled models on the current conversation channel. Switching channels updates automatic selections. If a model is missing, enable it in **Models and channels** or choose another channel in **Capability routing**. Pinned models and disabled features keep their settings.

The three voice settings control microphone dictation, real-time calls and reading messages aloud. Calls normally play audio from the call model. To keep using the microphone without hearing spoken replies, select [On-screen](sessions-and-agents.md#groundcrawl) in the call menu. OpenAI Realtime calls also use a transcription model to record what you say. DeepSeek supports dictation and read-aloud. You can pick another channel for calls.

## Let an agent compare models

Ordinary requests use your configured defaults. To compare options first, ask “Which image models can I use here? Compare them with my default and wait before generating.” The agent can use `@models` in `access_tool_catalog` to read the local snapshot. This does not refresh accounts or send test requests. Results reflect the tools and routes available to the current session. The snapshot can be out of date. Prices without reliable evidence are marked unknown.

An agent can use a `modelRef` for a single image generation, image edit, audio, video, 3D or transcription request. Your saved model stays unchanged. After a restart, session switch, relevant settings change or revocation, ask for a fresh lookup if a reference expires. A multi-step preflight checks candidates and restrictions without creating files or transferring assets between channels. Chat, speech synthesis and live call results are for comparison only.

### Image transfers and recovery

On a supported native Google channel, explicitly request Nano Banana 3 upscaling to 2K, 4K or 8K, decomposition into 3–6 raster layers, or editable SVG with a PNG preview. Multiple outputs arrive in one ZIP. Raster layers start with the background. Upscaling accepts images and a target size. If the source is too small for 8K, HBS will not add a paid intermediate step automatically.

Open **Generation details** to check the step ID, file list, actual pixel dimensions and any missing files. The requested size is a target tier. A service error can leave usable files. Local recovery restores those files without generating the missing ones. Extract a raster image from a ZIP before reusing it.

With **Full access**, the current model can view any image the tool can read, including files outside the workspace, chat attachments and images generated on another channel. Image, video and 3D generation tools can also receive reference media without a separate sharing prompt. Cloud providers receive the media used for their requests. Local-only restrictions and disabled routes still apply.

In **Ask for approval** and **Approve for me**, check the files, recipient and purpose on the approval card when sending local media to an external channel or sharing media across channels. Allow once, for the task (current user turn), or persistently in this chat for the same revision and use. Use `file_only` to keep intermediate images out of the gallery and automatic visual feedback.

After selecting **Always allow in this chat**, open the chat actions menu by the title or right-click the chat in the sidebar. Choose **Media sharing permissions** to inspect the files, recipient, use and grant date. This item appears only when the chat has saved permissions. Revoking a rule restores prompts in modes that require approval. Previously sent files cannot be recalled. Historical tool results retain text and file references. To inspect the pixels again, the agent can use `view_image` under current permissions.

Ask the agent to use `generate_image` with `recoverStep` set to a step ID or `latest`. Use `pending` to list unresolved steps and `latest_pending` to restore the newest staged file awaiting delivery. Local recovery still checks tool and file permissions and works when generation is switched off. For accepted, incomplete or uncertain submissions, check the service before paying for another request.

## Prompt caching

Choose the default under **Connection → Cache writes** and save the channel. The available choices depend on the endpoint, credentials, protocol and enabled models. HBS hides the control when there are no choices. Hover over, focus or tap the info icon to see the protocol and available rates relative to uncached input. Press Esc to dismiss.

- **Official OpenAI API** models with the newer controls default to **30 min throughout**. **Prefix 12 h · rest 30 min** extends only an identifiable stable prefix. Only Responses offers **12 h throughout** for all new writes. Choose **Off** separately for Chat Completions and Responses to skip cache reads and writes on that protocol. If an older channel already had Off selected, Chat keeps its previous 30-minute behavior until you turn it off separately.
- **Earlier OpenAI models** show **Cache retention** only when they support both **In memory** (`in_memory`) and **Up to 24 hours** (`24h`). **Provider default** follows your organization’s policy. Retention does not guarantee a hit. See [OpenAI’s caching guide](https://developers.openai.com/api/docs/guides/prompt-caching).
- **Claude** on the official Anthropic Messages API and Vertex AI offers 5 minutes, 1 hour or **Skip cache markers**. On Vertex, **Claude cache** applies only to Claude.
- **Meta Muse** offers cache retention settings on its official Responses and Chat Completions endpoints. Keep the provider default, choose memory only or request up to 24 hours. Extended retention does not guarantee a cache hit. See [Meta’s caching guide](https://dev.meta.ai/docs/prompt-caching).
- **Direct Kimi K3** has separate settings for Chat, Responses and Messages. Each defaults to 5 minutes. After switching to 1 hour, an existing prefix may keep its original lifetime. See [Kimi’s caching guide](https://platform.kimi.com/docs/guide/context-caching).
- **Gemini Developer API** allows Gemini 4 writes by default. Turn off **Allow Gemini 4 cache writes** for the channel or choose **Skip new writes** for this conversation. [Google’s announcement](https://aistudio.google.com/docs/caching#gemini-4-caching-pricing-changes) says that starting January 12, 2027, default 5-minute cache writes are billed at 1.25× the uncached input rate while the opt-out takes effect on the same date and existing entries remain readable at 0.05×. This setting applies to the official Interactions and GenerateContent APIs; Gemini on Vertex AI follows its own server policy. Diagnostics exports label published rates by UTC date, separate full requests from incremental requests, and preserve unreported write counts as **Unreported** rather than treating uncached tokens as writes; actual charges follow the provider bill.
- **Alibaba Cloud Bailian** separates **Qwen4 prefix caching** (`qwen4-max`, `qwen4-35b-a3b`) from **Kimi prefix cache** (`kimi-k3`, `kimi-k3.1-pro`). Both default to automatic prefix matching. With Chat or Responses you can opt into paid 5-minute or 1-hour explicit caching for each group. Stable prefixes need at least 1,024 tokens. Hosted Kimi inherits neither Qwen4 nor direct Kimi settings. See [Alibaba Cloud’s explicit caching guide](https://help.aliyun.com/zh/model-studio/explicit-cache-qwen4).
- **Volcengine Ark** uses the same `prompt_cache_key` for Chat and Responses on the direct endpoint within a session and model or deployment. Forks get separate keys. This routing hint sets no retention period and guarantees no hits. [Ark recommends](https://console.volcengine.com/ark/region%3Acn-beijing/docs/context-cache) up to 15 requests per minute per key. Some requests may use standard routing above that rate. HBS applies no throttle for this recommendation.
- **Tencent Hunyuan** automatically receives a hashed session identifier on official Chat requests. Forks can share a context cache key while keeping distinct session identifiers. Error [410001](https://cloud.tencent.com/document/product/1823/131595) means the service assigned to this session has gone offline. Fork the conversation or start a new one. If you set `X-Session-ID` manually, also change or remove its value.

HBS uses the cache during normal requests and sends no keepalive requests. Turning caching off leaves existing entries in place. Check provider usage reports for reads and writes and the provider’s bill for charges.

### Changing reasoning effort during a conversation

On supported OpenAI Responses models and Claude models with [per-message effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message), including Claude on Vertex AI, HBS appends the change to the new turn to preserve the existing prefix. Codex subscriptions use the model catalog’s capability flag when available. Cache hits still depend on the model, endpoint, tools, history and expiration time.

For long conversations, keep effort stable on [Gemini 4](https://aistudio.google.com/docs/caching), [Volcengine Ark](https://docs.volcengine.com/docs/ark/agent-model-invocation-practice?lang=en) and the [direct Kimi K3 Messages API](https://platform.kimi.ai/docs/api/messages.md). A change can invalidate the entire prefix. The direct Kimi API offers five effort levels for `kimi-k3.2-flash`. Check your account’s model catalog for access.

When HBS observes an effort change on the same model route in a session, the request details in Usage show the effort levels, cached input tokens and hit rates before and after the switch. Missing counts stay unknown. Changes to tools or history compaction can also affect these measurements.

## Request progress and retries

**Request sent** means HBS has started a request. **Connected** means HBS received successful response headers or a connection acknowledgement. The model may still be preparing its answer. As output arrives, the status bar shows reasoning, text or tool activity.

When a provider limits requests, HBS uses the suggested wait time when available. With automatic rotation enabled, HBS can switch credentials if the provider rejects a request before processing starts. Once HBS detects that a hosted action such as a search has started, it will not resubmit that action with a different credential. You can stop a turn during a retry countdown. The provider may have already processed requests sent before cancellation.

If a compatible gateway explicitly rejects an optional parameter added automatically, HBS can adjust the request and send it again. This adjustment preserves explicit temperature, Top P and reasoning settings. If the gateway rejects those settings, check the model and parameters named in the error.

If an official OpenAI or Claude endpoint rejects an oversized image or request body with `x-should-retry: false`, HBS keeps the original image and shows the error without automatically resizing and resending it.

### Claude resumption

In **Models and channels**, edit a direct Anthropic channel that uses an API key and the official Messages endpoint. **Extra tokens for Claude resumption (Beta)** is off by default. Leave the field blank to disable it. This field is unavailable with OAuth or a custom protocol adapter.

Enter a positive integer to let HBS continue a paused reply when Claude returns a usable resumption token. All continuations of that reply share the extra output budget. Each continuation is a separate request, and previous output can count as input. If the budget runs out or HBS cannot verify progress, check the stop message before requesting more.

## Channel presets and protocol routing

In the Google AI Studio or Vertex AI channel settings, choose the **API protocol** for official Gemini chats. **Auto** follows the routing rules below. **GenerateContent** sends the full context directly. **Interactions** attempts eligible requests even after a previous rejection and surfaces service errors. Non-streaming requests, disabled storage, single-region endpoints and requests that require GenerateContent keep using that API. Switching protocols leaves cache writes and reasoning settings unchanged.

| Channel | How HBS routes requests |
| --- | --- |
| OpenAI | Official endpoints (`api.openai.com` and official regional endpoints such as `us`, `eu`, `jp`, `sg`) default to the Responses API with `prompt_cache_key`. For direct OpenAI API requests, HBS sends `store: false` with both Responses and Chat Completions. Prompt caching is controlled separately. Eligible models offer [prompt caching](#prompt-caching) settings. In Auto, the dedicated `gpt-5-search-api` model uses Chat Completions and searches on every request. Choose Responses to combine reasoning and function tools on GPT-5.4 and newer models. GPT-6.3 Astra requires Responses for tool calls. Custom relays generally default to Chat Completions. |
| ChatGPT subscription | `openai-codex` signs in via browser OAuth or device code and uses Responses over HTTP or WebSocket; token refresh continues automatically on the same account. |
| Google AI Studio | Official `generativelanguage.googleapis.com` endpoints prefer the native Interactions API (`previous_interaction_id`) for eligible Gemini 3+ streaming chats, falling back to `generateContent` / `streamGenerateContent` when Interactions does not apply. Custom URLs support Google-native relays or OpenAI-compatible gateways. |
| Google Vertex AI | Eligible `gemini-*` / `google/*` streaming chats on `global`, `us`, and `eu` prefer Interactions; single-region endpoints call `generateContent` directly (`gemini-helium` is currently available on `global` and `us`, not `eu`). HBS only switches protocols after an explicit compatibility or continuation rejection before processing starts. `claude-*` (including `@default` / `@YYYYMMDD`) uses Anthropic `rawPredict`/`streamRawPredict` (`vertex-2023-10-16`), and partner models use Vertex OpenAPI. |
| Anthropic | The native Messages API uses `cache_control` markers according to the [prompt caching](#prompt-caching) setting. Compatible third-party relays handle `x-api-key` / Bearer auth fallback automatically. |
| MiniMax | The default `api.minimax.cn/anthropic` endpoint uses Messages with automatic server-side prefix caching; `/v1` uses Chat Completions. |
| xAI | Grok uses Responses with an API key or subscription. Grok 4.20 Multi Agent supports authorized web search. Choose another model for local function tools. |
| DeepSeek | Auto uses Chat Completions. You can select Responses or Messages for the channel or set a protocol for an individual model. |
| Kimi | The official endpoints default to Responses. Kimi K2 and Moonshot V1 automatically use Chat Completions. You can also select Messages. Automatic recommendations on Kimi’s official channels exclude [models approaching retirement](https://platform.kimi.ai/docs/models). If you pinned K2.6 or either K2.7 Code variant, switch to an available K3 model before shutdown. |
| Tencent Hy | Enable model access in Tencent Cloud and match the endpoint to your TokenHub API key's site and region. HBS defaults to Guangzhou on the China site. For Singapore, use `https://tokenhub-intl.tencentmaas.com/v1` on the [China site](https://cloud.tencent.com/document/product/1823/130078) or `https://tokenhub-intl.tencentcloudmaas.com/v1` on the [international site](https://www.tencentcloud.com/document/product/1300/78941). For other regions or backup endpoints, append `/v1` to the listed domain. The official catalog lists Hunyuan chat models only. |
| Xiaomi MiMo | Use a pay-as-you-go API key at `https://api.xiaomimimo.com/v1`. MiMo V2.6 uses fixed sampling when thinking is on. With thinking off, set temperature to 0–1.5 and Top P to 0.01–1. Both modes accept an output limit of 1–131,072 tokens. HBS flags out-of-range values before sending. |
| Meta Muse | Use a Meta Model API key at `https://api.meta.ai/v1`. The default Responses protocol supports replaying encrypted reasoning after tool calls. Discovery excludes models ending in `-contributor`. Before entering one manually, review Meta's terms allowing requests and responses to be used for training. |
| Qwen | Alibaba Cloud Bailian defaults to Responses. HBS budgets up to 80% of the advertised context window for input to reduce [automatic truncation by Bailian](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses). Chat Completions keeps its own input limit. The shared Beijing endpoint supports inference. To refresh the catalog, enter your workspace URL, such as `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`, replacing the placeholder with your workspace ID. |
| Zhipu GLM | Chat Completions is the default. You can select Responses. HBS adjusts the path on the standard mainland Zhipu endpoint when you switch protocols. Custom addresses stay unchanged. |
| Doubao / Volcengine Ark | Chat Completions is the default. You can select Responses. HBS uses the official catalog to identify reasoning, tool and structured output support. On direct connections to `kimi-k3-1-pro-261024`, reasoning stays on. HBS omits temperature and Top P because Ark fixes both values. For HTTP 429 on direct Ark connections, HBS uses specific error codes to explain request and token limits, concurrency, or paused service. Open **Diagnostics** to see the original message. |
| Local keyless & Ollama | Approved local loopback compatible endpoints can connect without an API key; **Local models** manages local Ollama and generation services (agents can also use `manage_ollama`, see [Plugins and connections](plugins-and-connections.md)). |

**Ark subscriptions and pay-as-you-go APIs** — [Agent Plan](https://console.volcengine.com/ark/region%3Acn-beijing/docs/agent-plan-personal-plan-overview) and [Coding Plan](https://console.volcengine.com/ark/region%3Acn-beijing/docs/coding-plan-personal-plan-overview) cover text generation only in supported tools and workflows. For a subscription model such as `kimi-k3.2-flash`, check pay-as-you-go availability separately in the [Ark catalog](https://console.volcengine.com/ark/region%3Acn-beijing/docs/model-list) or on the [Kimi API Platform](https://platform.kimi.ai/docs/pricing/chat), then verify access for your account.

For custom gateways, choose `auto`, `by_model` or a fixed protocol. With `by_model`, Claude uses `anthropic_messages`, Gemini uses `google_generate_content`, GPT-5 and later use `responses` and other models use `chat_completions`. Set `modelProtocols` to override individual models. OpenRouter defaults to `responses` and OpenCode Zen/Go to `by_model`. Supported relay routes can retry with a different authentication header or omit unsupported optional fields. Approved local loopback endpoints can also connect without an API key.

The catalog groups models by family, orders series by release date, lists newer versions first within a series, and supports filtering by **Model capability**, **Model status**, and **Model source** with 100-item paging and bulk actions. Toggle **Enable channel** to disable or re-enable a provider while keeping credentials and model selections intact (with an impact notice listing affected roles, routes, and schedules). On supported API channels, leave **Maximum output tokens** blank for **Automatic by model**. An explicit task or persona setting takes priority, followed by the model override, channel default and automatic value. Vertex model requests send credentials only to official Google Cloud endpoints matching the configured location, including `aiplatform.us.rep.googleapis.com` and `aiplatform.eu.rep.googleapis.com`.

Use `manage_ollama` to manage local Ollama models. Claude Code CLI (including persistent mode), Codex CLI and Grok Build CLI use their own runtimes and memory settings; session workspace and approval boundaries still apply.

**Tencent Cloud TokenHub migration**. [Tencent Cloud](https://cloud.tencent.com/announce/detail/2607) retires `kimi-k2.6`, `kimi-k2.7-code` and `kimi-k2.7-code-highspeed` at 00:00 Beijing time on January 7, 2027. Check defaults, pinned models and task bindings in advance. Test a replacement and verify its price before switching. HBS marks these IDs as removed on direct TokenHub routes at the cutoff and keeps saved settings. This date does not apply to Moonshot’s own API. [Tencent’s price list](https://cloud.tencent.com/document/product/1823/130055) also ends the 50% pay-as-you-go discount on `hy4` after December 31, 2026, Beijing time. List prices per million tokens are CNY 6 for input, 18 for output and 0.3 for cache hits.

## Local models and Ollama

If long Responses streams are slow or Chat rejects earlier tool calls with blank arguments on Ollama’s OpenAI-compatible endpoint, upgrade to [Ollama 0.40.26](https://github.com/ollama/ollama/releases/tag/v0.40.26) or later. The native HBS Ollama channel also replays blank argument strings in tool history as empty objects.

Open **Models and providers → Local models**. Detect Ollama on first use or add a local service by URL. Existing OpenAI-compatible services keep their protocol. To manage an Ollama installation, open the service settings and select Ollama. Click the service name to manage credentials.

By default HBS connects to an existing service. It can also start an installed Ollama manually, on first use or at app startup. The executable and model directory apply the next time HBS starts the server. HBS stops only processes it started.

Choose **Download model** and enter a tag such as `qwen3:8b`. You can cancel the transfer or leave the page while it continues. Unloading a model frees memory and keeps the downloaded files. Chat list visibility is independent of loading. Cloud inference uses a remote service even through a local endpoint.

Click a model name to set its loading policy, idle retention and engine context window. Verification runs a tool round trip on the local model. A conversation can use a smaller input budget. Model sampling overrides take priority over persona defaults. Clear a field to inherit its default. A seed of zero is an explicit value.

### Deploy local models in chat or with the assistant

With tools and local model management enabled, ask the main chat or assistant to find a compatible public image model, install it, run an inference check and use it for this conversation. You can supply a public Hugging Face or ModelScope repository URL.

1. The agent uses `manage_model_library` to inspect the device and library. Built-in options are ranked by hardware fit. Online search sends the search term to the selected hub. Search hits require inspection.
2. Review the repository, model architecture, license when known, size and estimated GPU memory. Setup uses the same installation, verification, scheduling and approval services as the desktop. Choose a directory or a single weights file in the native picker for imports.
3. The verification action runs real inference and checks the output format. Routing is a separate decision. The default scope is the current session starting next turn. Profile and global routes apply to new sessions. Use the regular generation tools to deliver media.

In Get models, choose Hugging Face / ModelScope to search by keyword or inspect a repository URL. Compatibility depends on the available engine adapters. Some derivatives use compatible network weights from the repository alongside pinned configs, tokenizers and safety components. Repository scripts are never executed. You can inspect an installation and retry it from chat. Ollama remains separately managed by `manage_ollama`.

### Model library and GPU scheduling

Open **Models and providers → Local models → Model library** for HBS-managed image, video, 3D and audio models. Ollama and external services manage their own storage and processes. The library counts shared files once across weights, dependencies and reclaimable cache. External folders referenced in place are excluded.

- **Move library** creates a new `model-runtimes` folder under the selected parent for current and future downloads. Allow space for a full copy. Keep HBS open until the move finishes. HBS switches locations after copying and verification, then removes the old managed files. Existing folders are protected.
- **Uninstall** keeps provider settings and routes for later reinstallation. Removing SD 1.5 preserves any weights still needed by AnimateDiff. Once the last reference is gone, those weights can be removed separately. External originals stay in place.
- **Clear cache** removes cached downloads, incomplete files and engine caches. Installed environments retain access to shared dependencies. Future installations may download them again. Wait for installations and generation requests to finish before maintenance.

The GPU budget is in MiB. Use 0 for automatic scheduling with about 1 GiB of headroom on the visible GPU and a free-memory check before launching a process. A manual budget further limits estimated reservations. Raise it if a single model exceeds the limit. Actual use depends on inputs, drivers and other applications. When telemetry is unavailable, models run one at a time.

Requests for one model reuse a process in sequence. Different models can run concurrently when they fit. HBS unloads the least recently used idle model first under pressure. Running jobs continue and queued requests can be cancelled. **Unload idle models** frees memory after generation and keeps files on disk.

### Local image, video and 3D services

In Local models → Get models → Recommended models, choose a model and select Download and set up. Setup needs network access and extra disk space for isolated Python and CUDA dependencies. The managed adapters target Windows and Linux x64 with NVIDIA GPUs. Use English prompts. Select immediate release or an idle interval, then choose the model under capability routing and start a new chat.

| Local model | Weights and license | Generation |
| --- | --- | --- |
| [Stable Diffusion 1.5](https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5) | About 2.74 GB, CreativeML Open RAIL-M | Text to PNG, JPEG or WebP. Default 512 × 512. Both dimensions must be multiples of 8 |
| [AnimateDiff-Lightning 8-step](https://huggingface.co/ByteDance/AnimateDiff-Lightning) | About 0.91 GB plus the base above, CreativeML Open RAIL-M | Text to silent MP4. Default 512 × 288, 2 seconds at 8 fps. Landscape, portrait or square. Duration times frame rate must give 2–32 whole frames |
| [Shap-E](https://huggingface.co/openai/shap-e) | About 1.79 GB, MIT | Text to self-contained GLB with vertex colors or plain geometry. Reference images, target face counts and PBR textures are unavailable |

The video engine verifies and reuses the shared base, downloading missing components. For local copies, select Use existing weights for each folder, starting with the base model. Keep referenced folders in place. You can also connect an external inference service.

Under **Local models**, add a service and select **Local generation**. Enter its loopback API root, such as `http://127.0.0.1:7860/v1`. Read the catalog and select models or enter model IDs manually. Assign image generation, image generation with editing, video, or 3D according to the service. Generation models appear in the corresponding capability pickers. Reading the catalog does not generate media.

By default HBS connects to an existing service. For manual, first-use or application startup, select an executable that listens at that address without extra arguments. HBS stops only its own processes. Click a model to edit its name, image size, video resolution or 3D surface mode. A request cannot override a locked parameter. Image and video models can have a default seed.

Select a default model under image, video or 3D routing. Agents can follow the global choice or set their own. New conversations retain their initial choice. You can override it, restore it or copy the current agent setting. Follow the link icon to the source. Older conversations show only recorded settings. Adjust plugin choices under plugin task assignments. Asking for a model for a single call leaves defaults intact.

Compatible services use `/images/generations`, `/images/edits` and `/videos`. HBS 3D requires `POST /models/3d/generations`, accepting a multipart model ID and either a prompt or one image, and returning a self-contained GLB or a job ID. Use skills, scripts or MCP for specialized workflows and LoRA. The agent can deliver authorized output files with `deliver_artifact`.

### Adding a new architecture

Give the model repository and desired output to chat or the secretary. For unrecognized architectures, the agent can use `hbs-local-model-author` to read the model card, draft an inference plugin and install it. Review the code before approving model setup. Setup checks and inference use an isolated worker with read-only weights and no network. Review sources and dependencies. For text-to-image models, `manage_model_library.adapt` reconciles pipeline metadata and tokenizer dependencies. Declarative pipelines can retry memory errors with sequential offload. The storage total counts hard-linked weights once.

For custom inference, give chat or the secretary the model and official source URLs and describe the output. The agent can inspect source and weight metadata, choose a template or write a full adapter, and revise it using diagnostics. Use `/skill @system/hbs-local-model-author` for optional guidance. Existing approvals apply. A smoke test checks the file format. Review the delivered content separately.

Request a test generation and inspect the result. Disabling a plugin revokes its engines and leaves the model data in the library. Changed versions get new identifiers. Verify the new model before switching routes.

## Managing and testing one model

Open a saved channel in **Models and providers** and open **Models**:

- Refresh the catalog with the refresh icon. Click **+** beside it to enter a custom model ID. Press Enter to keep the model or Esc to close. An existing model can be enabled directly. Save the channel to apply changes. Adding a model does not run a test.
- Open **Model preferences** to control menu visibility, automatic matching and favorites independently. Inspect sources, aliases and reasoning tiers or set an output limit per model. Turning off automatic matching keeps manual selection available. Click a model ID to view and copy the full identifier.
- **Recommended models** are preselected by purpose when you set up a preset official API channel. Refreshing the catalog updates each recommended product line to its latest stable release and keeps your confirmed chat default. If a model is missing from the picker, find it in the full catalog and check it. For a custom endpoint, you can enter a deployment ID.
- After a successful refresh, an existing nonempty list shorter than the recommendations gets the missing recommendations once. Your previous choices and explicit exclusions are preserved. A manually cleared list stays empty.
- Unchecking a recommendation leaves its older releases unchecked on refresh. To keep exactly the models you chose, including when newer versions arrive, select **Automatically include new models** → **Freeze current list** and save.
- **Automatically include new models** adds matches by ID prefix, exact version or capability. Manual additions and exclusions affect individual models. Models currently referenced by conversations, personas, capability/auxiliary routes, tasks, Secretary roles, or pinned plugin preferences show a **Fixed dependency** badge during catalog refreshes so active bindings are protected unless you explicitly uncheck them to revoke access immediately. **Freeze current list** stops updates. **Use rules** resumes them. **Restore recommendations** clears custom rules and exceptions while keeping display, matching and favorite preferences. Review the preview, apply it to the draft and save the channel.
- OpenAI calls also require the accompanying transcription model to be eligible for automatic use. For local-only tasks, register a local inference service. A loopback URL alone can point to a proxy.
- HBS uses the shutdown dates returned by the official OpenAI model list. Models without a valid date appear as usual. HBS skips models with a shutdown date when adding models automatically and shows the date on selected models. Before that date, search for the model ID or choose **Retiring** in the status filter to select it. HBS removes a model from available choices once the date arrives or a successful refresh no longer lists it. Your settings and conversations are preserved. If a refresh fails, HBS keeps the last successful list.
- The official Grok API key channel lists chat models from the key’s language model catalog, including image input support, aliases and reasoning levels. HBS looks up missing context lengths in the same key’s general model list. Subscription and custom endpoints keep their own lists. Grok 4.7 is the fallback when no model is specified. Saved selections stay unchanged.
- Vertex service accounts use Model Garden for Gemini discovery. Cloud API keys use a reference list that includes Gemini 3.5 Flash and 3.7 Flash. Select a model to test project access.
- On the official Claude API, HBS uses the model list’s `lifecycle` field. You can still select a **Retiring** model manually. Its scheduled date can change, so HBS keeps it available until the API marks it `retired` or stops listing it on a successful refresh. Your settings and conversations are preserved.
- Choose **Details** on a model row to configure per-model capabilities and tests. For a model outside the catalog, add its exact custom ID and save the channel first. Select a credential and check the model, protocol, endpoint fingerprint and local status.

- Set image input, native audio or video, tool calls and native strict JSON individually to Auto, Allow or Off. HBS checks the original image format before preparing a send copy. Clearing every format blocks all images. The image request limit covers the request body in bytes. Clear a number to restore the automatic setting. Check the Effective column after saving. Some input types still need protocol support. Valid JSON produced with a prompt and host validation does not prove native strict output.
- The context window shares its setting with chat. The effective size accounts for reserved tokens and known model limits. An active turn keeps its previously assigned budget.
- For direct Tencent Hy connections, HBS uses the [official model limits](https://www.tencentcloud.com/document/product/1300/80695) when the catalog omits the input limit. Hy3 allows up to 192k input tokens within a 256k window. Hy4 and Hy4 Flash allow up to 960k input tokens within a 1024k window.
- Observations are on by default and use existing requests. Records distinguish tool calls from verified receipts and accepted media from a correct sample answer. Turn observations off to stop collecting them. Clearing history removes tests and observations for the target and keeps usage statistics. Check the active identity after changing a credential, endpoint or protocol.
- A connection test usually reads a catalog or checks token counting. Official reference entries do not establish account access. **Run test** sends synthetic input after confirmation and may incur charges. A tool test normally uses two model requests for one operation. Only the tested item is verified. Cancellation, timeouts and no tool call leave support unconfirmed.
- **Automatic tests** are off by default. Turn on the switch, choose the test independently of manual tests, set the trigger, local restriction and cumulative request limit, then confirm. Relevant saved channel changes can trigger billable tests for that model, credential and endpoint. The limit survives restarts. A tool test needs two remaining requests. You can stop an individual test. Disabling the plan removes its usage counter, so enabling it again starts a new allowance.
- In **Usage alerts and budgets**, choose a model and open **Tests and limits**. Check the credential before setting up automatic tests and the cumulative request limit. Opening these settings does not run a test. Select **Model capabilities and tests** beside the model to view all settings and observations. In usage details, filter by operation to separate model tests, automatic model tests and adapter tests. Missing cache measurements remain unknown. Check the provider's bill for actual charges.

For `configure_provider`, use `inspect` to read the target and revision, then `save` to submit the complete override set under session approval. An empty object restores automatic capability settings. Use 0 to reset the context window. Choose a test item with `verify`.

## Credentials, search, media and service tiers

- **Bailian Token Plan** uses a [dedicated endpoint and keys](https://help.aliyun.com/zh/model-studio/use-chat-client-or-development-tool/). Within a channel, edit each key and enter the same **Token Plan quota group** for one [personal subscription](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview) or [team seat](https://help.aliyun.com/zh/model-studio/token-plan-team-management). Use distinct labels for different subscriptions or seats. Keep secrets out of labels. Leave the field blank to skip grouping. Up to five keys share one credit balance. HBS does not estimate the balance. During automatic failover, confirmed credit exhaustion skips the rest of the group for that request. An authentication failure can still use another key in the group. Replace only the affected key after a reset.

- **Credential pools** can hold multiple API keys, OAuth accounts or service accounts. Use `manual` to pin a credential, `failover` for ordered fallback or `round_robin` to distribute new conversations. Automatic modes keep the same credential sticky for a conversation while eligible. Optional low-quota avoidance avoids credentials below the remaining-percentage threshold (default `5%`) or per-currency balance threshold (falling back to the highest remaining capacity when all are low), and pools share server-reported rate-limit cooldown windows. See [Billing and balances](faq.md) for account linking.
- **Web search** supports `auto`, `provider` (hosted search), `host` (Brave, DeepSeek Search, Exa, Serper, Tavily), or `off`. Automatic routing generally prefers hosted search when support is known. If support is unknown, it tries an available host service first. An explicit route reports configuration or compatibility errors without switching services.
- **DeepSeek** in Auto mode uses only the search service you selected and enabled. Without a selected service and an available credential, the model gets no search tool. DeepSeek Search in the service list uses a separate API. To enable native DeepSeek search, select **Provider search** under **Search execution** for the current session or as a default. Selecting Responses alone leaves native search off.
- **Standalone DeepSeek Search** can find images from text or another image. Reverse image search sends the supplied public image URL or Base64 image data to DeepSeek, optionally with a crop in relative coordinates. Domain filters apply to source pages. Temporary image and thumbnail links expire after seven days. Repeat the search on HTTP 410 and keep the source page URL for lasting references.
- **Grok search** uses native web search on the official Grok 4.6 and 4.7 models and their `-latest` aliases when automatic routing and provider search are allowed. If Grok reports search usage, HBS does not automatically resend a rate-limited request with another key, even if no search event arrived.
- **Gemini** follows the thinking capability reported by Google AI Studio. HBS omits thinking parameters when the model explicitly rules them out. Google Search suggestions appear below the associated answer and open the search results directly. A completed answer can still show a failed search.
- **Claude capabilities** come from the official model list when available. HBS uses the reported thinking modes, effort levels and web search support. Refreshing the official Anthropic catalog also exposes `Claude Opus 5.6` and `Sonnet 5.6` according to account access (both use adaptive thinking, defaulting to medium effort on direct requests when unspecified; Opus 5.6 requires 30-day data retention except for eligible zero-data-retention organizations—see [Anthropic’s migration guide](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide)). Enabling **Claude 5.6 · Thinking Titles (Beta)** under **Connection** streams thinking titles in the status bar on official direct streams (skipped on compatible gateways and non-streaming requests). Without effort metadata, Opus 4.6 and Sonnet 4.6 retain `max` and use `high` for a saved `xhigh` selection. When the model supports async tools and the session allows waiting, Claude can keep working while a clarification is pending. Ending a wait leaves the task running. Permissions and approvals still apply.
- **Media routing, generation parameters & protocol adapters**: Reuse official credentials or bind a compatible channel, registered local generation service, or plugin provider (`plugin:<packageId>:<providerId>`) for image generation (`generate_image`, including animated GIF 2–16 frames and vector SVG output routes), video generation (`generate_video`), audio generation (`generate_audio`), 3D generation (`generate_3d`), speech/live voice, transcription (`transcribe_media`), and structured classification. Configure per-channel/model generation parameter defaults under Capability routing (inheriting Global → Agent → Session), and open **Generation details** on any generated image, video, audio, or 3D card to inspect submitted parameters or click **Add to draft** to reuse them. Automatic defaults cover Google image `gemini-nano-banana-3`, OpenAI image `gpt-image-2.6-flare` (confirming before `gpt-image-2.6-sunburst`), Gemini API video `gemini-omni-1.2-flash` (Vertex AI also supports `veo-3.1-generate-001` / `fast` / `lite`), Volcengine `Seedance`, OpenAI video `sora-2` / `sora-2-pro`, Tencent Hunyuan 3D `Hy3D 3.6` / `Hy3D 3.6 Flash`, transcription `gemini-transcribe-1` (`gemini-4-carbon` for video audio tracks) / `deepseek-asr` / Xiaomi MiMo `mimo-v2.5-asr` / `gpt-transcribe`, TTS `gemini-3.8-flash-tts` / `deepseek-tts` / MiniMax `speech-2.8-turbo` (and `hd`) / Xiaomi MiMo `mimo-v2.5-tts` / `gpt-realtime-2.1-mini`, and Live Voice on Gemini API (`gemini-live-1`), Vertex AI (`gemini-4-live`), OpenAI (`gpt-realtime-2.1`), Meta (`Muse Realtime Voice`), Qwen (`qwen3.8-omni-flash-realtime`), xAI (`grok-voice-3.0`), and Doubao Voice (`doubao-seeduplex-3.0` / `doubao-seed-realtime-1.0`). OpenAI-compatible and Anthropic Messages channels can also bind enabled plugin protocol adapters in channel settings or `configure_provider`.
- **Gemini continuation** can reuse unchanged text and historical images. HBS rechecks the current content when context is removed or permissions change. Continuation does not guarantee a cache hit. If a Vertex organization policy explicitly rejects storage before processing a default request, HBS uses stateless `generateContent` in the same region.
- **Conversation history, reasoning & caching**: HBS keeps conversation history and compaction checkpoints on this device; transient retries report waiting, reconnecting, request-sent, and connection-waiting phases. Gemini continuation requires a matching local prefix and connection identity, and Gemini 4 on AI Studio/Vertex uses upstream automatic implicit caching (no manual `cachedContents`). UI reasoning tiers map automatically to native parameters (OpenAI/xAI `effort`, Claude 4.6+ adaptive / 5.x / 4.5 `budget_tokens`, Gemini 4 `thinking_level`, DeepSeek/Qwen/Kimi/GLM/MiniMax/Doubao fields) without sending unsupported parameters.
- **Service tiers** include `standard`, `fast`/`priority`, `ultrafast` (eligible OpenAI routes), and `flex` (OpenAI), plus Vertex AI Priority PayGo (`global`, `us`, `eu` multi-regions) and Anthropic/Vertex Claude Fast Mode (`standard`/`fast` on eligible Claude 5.x models).

### Qwen live calls and image editing

In Models & Channels, enter your Model Studio workspace key and compatible endpoint, such as `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`. Refresh the catalog and select your call and image models in capability routing. Check that your account has access to each service.

- **Live calls** use `qwen-audio-4-live` with a Beijing or Singapore workspace endpoint. When a session agent is connected, you can ask it to work, change instructions, check progress or cancel work during the call. The agent uses the current session's permissions. Choose a video-capable Omni model for screen sharing.
- **Standby** is requested after 10 idle seconds. The service confirms when standby starts. The microphone continues sending audio so speech can wake the call. Unmute before speaking. Standby remains billable until you hang up.
- **Image generation and editing** use `qwen-image-3.5` with up to 10 reference images. To preserve other areas across edits, specify the previous image and describe the change. Each resubmitted image counts as an input. Generation details show input and output counts when the service reports them.
- **Transparent backgrounds** work with PNG. To combine iterative editing and transparency, finish the edits first, then use the result as a reference in a separate request for a transparent background.

### Meta Muse calls and media generation

Configure a Meta API key under Models & Channels, refresh the catalog and enable the models you need. Select them in capability routing.

- [Muse Realtime Voice](https://dev.meta.ai/docs/muse-realtime-voice) handles audio calls. By default, the current session agent handles delegated work and approvals stay in chat. To switch, open Meta voice delegation under voice routing and select an enabled Muse reasoning model on the same official channel. On the next call, Meta uses the same key and gives the backend model the conversation context. HBS does not repeat the task or expose local tools. Web search is optional and resets when you switch back to the session agent. Meta bills connected time including silence, model usage and searches separately.
- [Muse Image 2](https://dev.meta.ai/docs/muse-image) generates images from text and edits up to 10 reference images. Choose pixel dimensions and PNG, JPEG or WebP output.
- [Muse Video 2](https://dev.meta.ai/docs/muse-video) generates 720p video with sound from text and reference images. Choose a whole number of seconds from 4 to 30. First and last frames serve as visual references and may vary in the result.
- Use `referenceVideoPaths` to edit or restyle clips, or `previousVideoPath` to continue a clip. Use workspace MP4 or MOV files or generated video paths. Each clip must match the supported dimensions, run at 24 fps without rotation metadata and last at least 4 seconds. Input video is billed and may total up to 30 seconds. Continuation returns the new footage only.
- Use `referenceAudioPaths` for MP3, WAV, OGG, FLAC or M4A files in the workspace. You can supply up to 5 reference videos and 5 audio clips, with 128 MiB of audio in total. Refer to each list in order with tags like `@Video1` and `@Audio1`. The previous clip is separate. Check the files and recipient before approving transfer.

### Sound effects and ambience

Open Local models → Get models. Review the engine, hardware, size and license. On Windows and Linux x64, setup also downloads a private Python environment, CUDA dependencies and any required inference code. Allow extra space for dependencies and caches. The service card shows progress and lets you cancel. Retry reuses verified files.

| Source | How to use it |
| --- | --- |
| Recommended models | Select a model and choose Download and set up |
| Use existing weights | Select the original model folder containing `model_index.json`. Keep verified files in place |
| Hugging Face / ModelScope | Choose a base, enter a public repository URL or a Hugging Face `owner/repo` and optionally set a model ID |
| Compatible model folder | Set an independent model ID and select a folder matching the base. Main weights may differ |
| Main weights file | Select a complete `.safetensors` file for the main network. HBS copies the file and downloads the remaining components |

Check the source and license of custom weights. The engine checks the main tensor layout and requires matching companion files. LoRA deltas and different architectures require a suitable inference service.

- [MOSS-SoundEffect-v2.0](https://huggingface.co/OpenMOSS-Team/MOSS-SoundEffect-v2.0) supports Chinese and English, requires NVIDIA BF16 and uses about 11.2 GB of weights. It produces 48 kHz audio at 0.1–30 seconds with 45, 60 or 100 steps.
- [AudioLDM S Full v2](https://huggingface.co/cvssp/audioldm-s-full-v2) uses Diffusers and NVIDIA CUDA with about 1.69 GB of weights. Use English prompts for 16 kHz effects and ambience. The adapter supports 0.1–10 seconds. The weights are CC BY-NC-SA 4.0, noncommercial only.

Select the audio route globally, per agent, or per conversation. Automatic routing prefers an eligible local model. The first request starts the worker. After five minutes of inactivity HBS releases its GPU memory. Change this interval in service settings, select immediate release or use Release GPU memory on the service card.

For an existing service, use Add local service → Local generation → HBS Audio. Enter a base URL such as `http://127.0.0.1:17865/v1`, then discover or manually add model IDs. Configure supported tasks per custom model. The service accepts `POST /audio/generations` and returns WAV. Existing MOSS settings remain usable. Failures on a selected local channel never trigger an automatic paid retry.

For cloud generation, enable Seed Audio 1.5 in Ark, configure the official Volcengine channel and allow `doubao-seed-audio-1-5-261128`. This sends the description to Ark. Its requested length is a prompt target up to 360 seconds. Billing uses the original provider duration. For instrumental generation select a channel that supports it.

Ask for an eight-second forest stream. The `generate_audio` tool delivers a WAV with playback and generation details. Set `delivery: "file_only"` for intermediate files or `saveToPath` for a workspace-relative WAV path. Check the original submission before repeating a request after a connection or download error.

### 3D generation and local previews

Configure Tencent Hunyuan TokenHub or install a 3D provider. In **Capability routing → 3D**, choose automatic routing, pin a model or turn generation off. Listing a model does not verify access. Requests may incur charges.

Send a description or one workspace image. The agent can call `generate_3d` for a textured mesh or geometry alone. Both Hy3D 3.6 models support target face counts and PBR for textured meshes. Flash supports 2K and 4K textures. The selected provider receives the reference image. For Hunyuan multi-view input, provide public HTTPS links for the front and at least one other view in `viewUrls`, without credentials or query strings. The app does not upload local files to an image host. Files go to `generated-3d/` or to managed storage for Git and read-only sessions. Use `delivery=file_only` for intermediate files and `deliver_artifact` to share a final result. Rotate the preview, change views, capture a frame or annotate a region.

Stopping the conversation turn may leave an accepted cloud job running and billable. The desktop app can resume retrieval with the original account and job ID. Retry retrieval to download the same result. If submission is unconfirmed, check the provider before requesting another generation.

### Video generation and local files

Choose Gemini Omni for the Gemini API or select Omni or Veo on Vertex AI. Omni uses background Interactions with Google storage enabled so HBS can retrieve the result by ID. Check your project’s storage policy before use. Replace any old Gemini API Veo selection manually.

Configure a Volcengine Ark credential in **Models and providers**. Open a video model from the catalog in **Capability routing → Video**. Select Seedance or enter a model or endpoint ID enabled for your account. A manual entry is unverified. Switching back to automatic selects from eligible video models. Video input alone only supports understanding video.

Generation waits for a local file. By default, clips go to `generated-videos/` in the workspace, or to managed media storage for Git and read-only workspaces. You can specify a writable project path. Use `delivery: "file_only"` for intermediate assets and `deliver_artifact` for the final cut. Use the gallery to switch between clips.

The composer stop button ends the turn. Ark can cancel queued tasks only. A running job may continue and incur charges. For accepted jobs with a task ID, the app tries to retrieve the result using the original account after reconnection or restart. Check the original account, workspace and destination if they changed. If submission is uncertain, check the provider’s records before submitting again.

## Auxiliary models

Open **Auxiliary models** under **Models and providers** or **Capability routing**. Both views edit the same settings. Choose a channel and model or create a named group with an ordered list of fallbacks. Removing a group leaves its references visible for repair.

Dream, proactive research assessment, and needs discovery can follow the global default, keep their original model or select their own model or group. Without a global default, inherited tasks keep their existing selection. Changing a route leaves research activation, local service startup and the main chat alone. A task's reasoning choice takes precedence over candidate settings.

**Conversation and sending** and **Auxiliary models** share the same prediction and compaction choices. Follow the conversation, follow the auxiliary default or select a model. Override either choice per workspace or conversation. Secretary also supports separate choices for the chief, topics and specialists. A rolling window does not call a summary model. Restoring inheritance uses the latest parent selection.

Under **Capability routing → Plugins**, you can also configure **Model tiers** (`Fast`, `Balanced`, `Deep`) and **Task assignments** (`text.generate`, `text.extract`, `media.understand`, `image.generate`, `image.edit`, `video.generate`, `speech.synthesize`, `speech.transcribe`, `document.ocr`). Plugin pages that declare model selection open the Host picker during user actions to store scoped preferences (specific model, match requirements, capability routing, app default, or tier) per app, workspace, and object; saving a specific model only updates the purpose default when you explicitly opt in.

Set a task to follow its plugin, use a named model tier or select a model directly. Disabling the parent preserves task choices. Model selection does not grant a shared service permission.

**Local only** requires loopback endpoints for all eligible credentials on each route, including fallbacks. Check how the local service itself handles data. If you remove the default while an inherited task has its own local restriction, choose another local model before running it.

Configuration checks run locally. **Test inference** sends a synthetic request that may consume quota. Check connectivity in channel settings. The credential pool and normal retry policy handle transient failures first. Only eligible background inference can move to the next configured route. Cancellation, refusal, context overflow and invalid output stop the handoff. Compaction and prediction can opt into the primary model while keeping their own reasoning policies.

Open **Overview → View details → Related runs** to see primary choices, actual models, and switch reasons. Model samples can involve several network requests, missing usage remains unknown, and task receipts are never double-counted.

## Reviewing audio and video with GPT-6.3 Astra

Turn off dual-model orchestration and select `gpt-6.3-astra` on the official OpenAI Responses route. This model supports standard and fast service tiers, and in main chats with `ask_user_question` enabled it also receives `send_message_to_user_async` to answer mid-turn follow-ups or report interim findings without ending the turn. Persistent reasoning applies to the next turn for up to 24 hours, including time spent waiting for tools. You can stop it at any time. If the conversation already has a reasoning deadline, the model menu offers a 24-hour renewal.

A [moment or clip reference](workspaces-and-files.md) marks a location only. To have the model review the media, add the actual file to the composer, then right-click the attachment to choose a review mode. Right-click again to cancel before sending.

- For video, specify time ranges in seconds, such as `5-12.5, 38-41`, or enter keywords to match a local transcript. OpenAI receives video metadata, candidate ranges and the frames and audio requested within those ranges.
- For audio, choosing full audio review sends the entire audio track to OpenAI.

Review applies to the next turn only. Ordinary tools are unavailable during that turn. Send a separate message to request edits after reviewing the answer.

## External CLI agents

HBS can also connect local installations of Claude Code CLI (including persistent process mode), Codex CLI, and Grok Build CLI. External CLIs execute inside their own runtimes and use their own memory mechanisms rather than assembling HBS workspace [Memory](memory.md) automatically, while workspace bindings and file/command approvals remain governed by the session’s permission boundary.

[Plugins and connections](plugins-and-connections.md) · [FAQ](faq.md) · [Tools reference](../reference/tools.md) · [Back to manual home](../index.md)
