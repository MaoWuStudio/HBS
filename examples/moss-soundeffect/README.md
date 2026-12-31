# MOSS SoundEffect v2.0 本机服务

在「本地模型 → 获取模型 → 推荐模型 → MOSS-SoundEffect-v2.0」中可下载或导入权重。托管模式通过进程管道调用本目录的推理程序，按需启动并在空闲后退出。使用托管模式时无需执行下方的 HTTP 服务命令。

## 托管模型约定

- [安装器](../../electron/services/providers/local/model-package-install.ts) 使用版本化清单指定权重、推理代码、解释器和依赖。文件校验与环境检查通过后才发布安装完成标记。应用数据目录中的 `model-runtimes` 保存独立环境、缓存和下载文件，导入的权重保留在原位置。
- [工作进程](../../electron/services/providers/local/model-worker.ts) 接收单行 UTF-8 JSON，返回四字节小端无符号长度和二进制文件内容。诊断使用标准错误。一次只处理一个请求，完成后才开始计算空闲时间。[Host](../../electron/services/providers/local/managed-models.ts) 管理安装状态、进程所有权和取消操作。
- [模型目录](../../shared/contracts/localModelCatalog.ts) 定义用途、参数范围与引擎。[引擎注册表](../../electron/services/providers/local/model-engines.ts) 提供宿主维护的入口、依赖和工件版本。兼容的主权重可从本机或公开仓库导入，自定义仓库不能指定执行命令。新增推荐条目时提供描述和文件摘要，新增引擎时再实现适配程序。
- [来源解析](../../electron/services/providers/local/model-sources.ts) 只取清单内的相对路径，固定仓库修订。自定义模型只允许替换主网络的 safetensors，按张量名和形状验证，其他文件按基座 SHA-256 校验。
- [win.lock](../local-engines/win.lock) 和 [linux.lock](../local-engines/linux.lock) 是面向 Python 3.12 和 CUDA 12.8 的推理依赖，按平台使用 uv 编译并保留散列。更新时复核官方项目依赖、许可与下载来源，递增清单版本并执行冷启动测试。

## 手动接入外部 HTTP 服务

在具备 CUDA 和 BF16 支持的电脑上，按 [OpenMOSS 的推理环境说明](https://github.com/OpenMOSS/MOSS-TTS/tree/6d24d68d3cb785c9ce8b627e18e1ae83c162c7f0/moss_soundeffect_v2) 准备 Python 3.12 和依赖。将官方推理仓库放在工作目录的 `OpenMOSS` 下，将 [模型仓库](https://huggingface.co/OpenMOSS-Team/MOSS-SoundEffect-v2.0/tree/517659da401f2702565ddafda9379efc7ccfc6ab) 的完整权重与配置放在 `models/MOSS-SoundEffect-v2.0` 下。确认 `model_index.json`、`text_encoder`、`tokenizer`、`transformer`、`scheduler` 和 `vae` 都已下载，权重文件是实际内容。

## 启动和使用

在上述 Python 环境运行以下命令，将示例目录替换为自己的工作目录。

```powershell
python examples/moss-soundeffect/server.py --root E:/HBS-LocalAudio
```

在「本地模型 → 添加本地服务」选择「本地生成」，服务协议选择 HBS Audio，使用地址 `http://127.0.0.1:17865/v1`，读取目录或手动添加 `MOSS-SoundEffect-v2.0`。若通过 `--port` 更换端口，同步修改服务地址。在「能力路由 → 音频」选择该服务后，请智能体生成一段独立音效。

- `GET /v1/models` 返回此服务的唯一型号。
- `POST /v1/audio/generations` 接收 JSON 字段 `model`、`prompt`、`seconds`、`steps`、`seed`，成功时直接返回 48 kHz 单声道 WAV。一次处理一个请求，忙碌时返回 HTTP 409。
- 本示例服务要求种子为 0–2147483647 的整数。时长可选 0.1–30 秒，精确到 0.1 秒，步数可选 45、60 或 100。省略时长或步数时，服务分别采用 6 秒、60 步。外接服务的参数范围由实际部署决定。仍在使用旧版脚本时，请显式传入时长和步数或更新脚本。
- 服务仅允许对应的回环 Host，不接收网页跨域调用。无需密钥。同一台电脑的其他程序也能向此端口发送请求，请在个人设备上使用。首次加载需要时间，中止请求后已开始的本地推理可能继续到本次计算结束。
