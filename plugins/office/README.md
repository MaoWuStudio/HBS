# HBS Office 文档包

本包提供 Word、Excel、PowerPoint 与 PDF 技能。模型编辑、重算、导出与检查沿用当前命令授权和沙箱。Windows 由 `DocumentRuntimeService` 准备并缓存受管 Python 与 Collabora Office 的离线转换组件。Linux 和 macOS 在构建时校验并随包提供 Python 运行环境，版式转换与重算使用本机 LibreOffice。Linux 使用 `/usr/bin/libreoffice`，macOS 使用 `/Applications/LibreOffice.app/Contents/MacOS/soffice`。

## 格式能力与组件锁定

| 格式 | 编辑与结构检查 | 预览、重算与导出 |
| --- | --- | --- |
| Word | `python-docx`、精确 OOXML、兼容命名空间校验（不静默吞错） | `docx-preview`（`0.4.1`）；按平台调用转换引擎分页并导出 PDF |
| Excel | `openpyxl`、`XlsxWriter`、`office.py inspect` / `edit-inputs` 及精确 OOXML | 完整表格视图；在工作副本中重算与 PDF 打印区域预览 |
| PowerPoint | `python-pptx`、精确 OOXML（保留可编辑对象） | 静态幻灯片 PDF |
| PDF | `pypdf`、`ReportLab`、表单检查 | `pypdfium2` 页面图像、内置 PDF 查看器与本地 OCR（Windows.Media.Ocr 或 Tesseract） |

- Python、包依赖与字体锁文件见 `plugins/office/runtime/runtime-lock.json` 和 `scripts/build/posix-documents.lock.json`；许可说明见 `plugins/office/runtime/COMPONENTS.md`。
- Windows x64 使用 [Collabora Office 组件](collabora/README.md)中的 `COConvert.exe`。组件版本和归档散列见 [运行时锁文件](runtime/collabora-lock.json)。首次使用时解压并校验，原有的 LibreOffice 缓存保留。
- Windows 转换器不含瓜拉尼语拼写词典和印尼语、俄语自动断词数据。启用自动断词的文档在预览或导出时可能出现换行或分页差异，原文件内容不变。详见[组件来源](../../third_party/collabora/SOURCE.md)。
- Collabora 生成的 XLSX 可能把溢出错误写成 `#VALUE!`。遇到缺少富值记录的此类错误时，HBS 用同一输入另存 ODS，按工作表和单元格位置核对 `#SPILL!`。核对结果仅用于本次审计，含错候选不会覆盖目标工作簿。

## 批量编辑与核对

可以让智能体按段落或幻灯片对象修改文字、比较两个版本的内容和版式，或用多组输入试算同一份工作簿。建议指明目标和需要核对的结果。例如“保留预算表原件，把单价分别改成 80、100 和 120 试算，列出各方案的净利润和公式错误”。

Word、Excel、PowerPoint 技能在读取后提供受管 Python 与 `helpersDirectory`。用 `<python> -B -X utf8 builder.py "<helpersDirectory>"` 运行工作区脚本。每个技能的 `references/artifacts.md` 提供对应示例，按需通过 `skills_read` 读取。文件操作沿用现有命令工具和权限。

```python
import sys
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art

before = art.open("draft.pptx")
print(before.find("第一季度"))
after = before.edit([{"slide": 2, "old": "第一季度", "new": "第二季度"}], output="review.pptx")
print(before.compare(after))
print(before.compare_layout(after))
print(after.render([2])["pages"][0]["image"])
```

- `art.create(path)` 在上下文中提供原生文档对象，正常退出时保存新文件。用 `art.open(path)` 读取既有版本，`edit` 将一批修改写到明确指定的目标并返回新版本。源文件变动后重新打开。若需对比，请使用独立输出路径。
- 直接替换跨样式的连续文本时，未变化的前后缀保留原文字片段与样式，修改部分沿用首个受影响片段的样式。`compare` 返回变化数量，`details=True` 列出位置和前后值。表格使用 `details="edits"` 时，仍统计缓存变化并在 `omittedCacheChanges` 给出条数，明细只列输入和公式修改。对比按段落位置、幻灯片位置与对象 ID、工作表与单元格地址进行。包部件差异可提示样式、媒体等其他变化。重排可能让后续多项发生位置变化。
- PowerPoint 的 `slides([2])[0]["typographyIssues"]` 可在无渲染引擎时检查标题是否小于主要正文，`compare` 的 `newTypographyIssues` 只列出新增或变化的提示。检查针对标题和正文占位符，按多数可见字符的字号、版式和母版继承及文件保存的自动缩放估算。普通文本框、强调样式和实时重排需目视核对。提示不阻止保存，也不会自动改写标题。
- `compare_layout` 按页比较指定分辨率下的像素，`check_layout` 标记疑似空白页、文本超框等问题。文本层顺序、装饰性出血、字体替换等都会影响判断。打印版式无法验证全部单元格、公式、动画和视频，需另查结构与实际页面。
- 同一 Python 进程中的同一文档对象复用解析结果、PDF 和已生成的页面图，检查原件版本和缓存文件摘要。需要重新转换时显式传入 `refresh=True`。预览缓存不跨会话共享，也不使用宿主的预览权限。
- 命令行可用 `office.py inspect <file> --summary` 只取摘要，或用 `--output report.json` 另存完整报告。`office.py render <file> --pages 1,3-5 --summary` 仅生成指定页图片并返回路径，完整文字在渲染清单中。可用 `--region X Y WIDTH HEIGHT` 从左上角按 PDF 点裁剪，裁剪图不附整页文字。首次转换仍生成完整 PDF。

## 恢复任务和增量检查

在工作区运行 `before.check_layout()` 后保存 `token = before.checkpoint()`。下一次命令在同一目录中通过 `before = art.resume("draft.pptx", token)` 恢复。记录保存在工作区的 `.tmp/document-previews/` 下，含文档内容、稀疏表格数据和已有预览，请按原文档的敏感程度处理。恢复会校验文件、运行环境及缓存摘要。文件改变、缓存损坏或组件更新时，重新用 `art.open` 打开。

`before.review_changes(after)` 核对结构、页数和逐页像素，结合文字及对象信息复用相同页面的机器检查结果。返回的 `reviewPages` 是待查看的新增页与变化页，删除页另列。仍需验证整份文档的分页和工作簿数据。此路径比较的是打印结果，新版本要重新转换一次。检查结果不会自动设为目视通过。

## 结构和可读性核对

- `summary()["package"]["features"]` 统计原始 XML 中的书签、域、表格、验证、筛选、动画时间树等。对比时 `featureChanges` 列出数量发生变化的项目。数量相同仍需核对具体内容和 ZIP 部件。
- Word 的 `outline()` 按段落样式继承识别大纲级别，`tables([1])` 提供对应单元格的正文段落编号。合并和嵌套表格按原始结构返回。用这些编号对照 `find` 的结果再编辑。正文段落编号和 Writer 视图段落编号各自独立。
- Excel 的 `region("Budget", "A2:D6")` 包含稀疏数据、公式、直接样式、合并及验证范围，包括扩展列表。传入 `resolve_lists=True` 可读取枚举项和绝对引用区域的缓存值，动态来源标记为 `unresolved`。`drawings("Budget")` 显示绘图锚点、标准图表的分组和序列引用。请用实际预览核对正负方向和标签。若 Excel 省略坐标轴或图例与标签重叠，可用 `format_column_chart(sheet, name, output=...)` 显式显示普通二维柱形图的两条轴，为标题和图例留出空间。名称来自 `drawings()`。指定 `print_area` 时会替换该工作表的打印区域，请在图下方和右侧留出余量。可在一批 `edit` 中给 `range` 传等大的 `values` 矩阵，或用左上角的 `formula` 相对填充。可选 `styleFrom` 沿用同表某单元格原有的直接样式。保留工作表名称中的空格。检查 `invalidDefinedNames` 及对比结果中的 `cellChanges`，区分输入、公式本身和缓存变化。
- Excel 桌面版可能拒绝打开文档属性带 `xml:space="preserve"` 的工作簿。部分库在标题首尾有空格时会写入这个属性。`summary()["package"]` 的 `compatibilityWarnings` 会指出风险。创建、编辑和重算工作簿时，HBS 仅在写出的 `docProps/core.xml` 中移除该属性，保留属性原文、单元格空格及自定义属性。重算回执用 `normalizedPropertyParts` 列出对应部件。
- 柱形图、条形图的负数可能在部分引擎中被画到零轴的另一侧。[OOXML 定义](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.drawing.charts.invertifnegative?view=openxml-3.0.1)中的 `invertIfNegative` 控制颜色，部分版本的[图表实现](https://github.com/LibreOffice/core/blob/libreoffice-26.8.3.1/chart2/source/view/charttypes/BarChart.cxx#L682)会对数值取绝对值。对 25.x 和 26.x 引擎，HBS 在临时预览副本上关闭这个标志，原生视图与 PDF 都保留正负方向。发生调整时，脚本的 `engine.previewAdjustment` 列出图表部件。负数反色效果可能和 Excel 不同。原始文件和重算回填的图表不受影响。升级引擎时需重跑正负柱方向测试。
- 三类文件都能核对直接颜色和文档主题色，按 [WCAG 2.2 文字对比度](https://www.w3.org/TR/WCAG22/#contrast-minimum) 提示复核。Word 的 `designIssues` 检查有纯色底纹的文本。Excel 区域报告的 `conditionalCells` 按缓存值、规则优先级和停止条件估算颜色，支持常用比较、简单单元格条件及色阶。`unverifiedConditionalFormats` 列出需要验图的规则。PowerPoint 的 `typographyIssues` 提示文字对比度，`groupMembers` 给出嵌套成员的幻灯片坐标和分组路径，`groupIssues` 标记越界、未知坐标或被后绘制的不透明矩形完全遮盖的风险。分组较多时，`group_review([4, 12], shape=17)` 只列出诊断涉及的成员和指定对象。可用 `render_shape` 查看组内对象，`compare` 的 `newGroupIssues` 区分新增提示。透明、渐变、部分遮挡和字体替换仍需查看实图。

## 创建和修改可编辑图表

在 `hbs_artifact` 的文档对象上使用 `add_chart`、`edit_chart` 和 `check_charts`，可处理普通二维柱形、条形、折线、面积、散点、饼图、圆环图和柱线组合图。编辑时按绘图名称选择对象，可改标题、图例、轴标题、数值格式、标签、序列颜色和单个数据点颜色。系列和数据点编号从 1 开始。保留未参与修改的部件，写出前回读候选文件。

- 三种格式都支持 `kind="combo"`。系列先排柱形，再排折线，默认最后一个系列为折线。多条折线用 `line_count` 指定数量。折线默认使用右轴，可传 `secondary_y_title="利润率", secondary_value_format="0%"`。量纲相同时可用 `secondary_axis=False` 共用主轴。修改现有组合图时按 `seriesStyles[].editIndex` 选择系列，分组内的 `series` 编号各自从 1 开始。
- 柱线组合图按第一组可核对的系列分类，逐项比对各系列的分类层级、长度与顺序，允许引用不同区域。遇到 `category_order_mismatch` 时，用 `referenceEditIndex` 和 `editIndex` 定位系列，`point` 从 1 起标记首个差异，`expected` 和 `actual` 给出两边的分类值。新建、引入错位的修改和错位时的缓存刷新不会覆盖输出。修复时保持分类和数值成对，核对后再刷新。
- 已有的工作表级名称可用 `Data!Sales` 绑定。支持带工作表名的绝对 A1 引用，以及按 `OFFSET(Data!$B$2,0,0,COUNT(Data!$B$2:$B$50),1)` 定义的单列范围。检查结果的 `resolvedRange` 显示当前范围。刷新缓存保留名称引用。其他间接引用仍需单独核验。

- [Excel](skills/excel/references/artifacts.md#editable-charts) 用两个单元格定位图表角点，数据绑定到本工作簿中的 A1 行或列。先重算源公式，再用 `edit_chart(..., refresh=True)` 明确更新常规引用的图表缓存。 目标打印机分页已知时，向 `check_charts` 传入单页覆盖的单元格范围，如 `page_area="F1:N40"`，即可用 `pageFit` 核对双单元格锚点。请在页面边缘留出余量，实际打印时选中工作表单元格。
- [Word](skills/word/references/artifacts.md#editable-charts) 在正文指定段落后插入行内图表。[PowerPoint](skills/powerpoint/references/artifacts.md#editable-charts) 用幻灯片页码和位置指定图表。创建时只嵌入提供的矩阵，已有图表可用 `inputs` 修改内嵌 XLSX 的输入值并刷新图表。
- `check_charts` 核对系列引用、长度、缓存点、坐标轴与关系。数值序列的 `maxAbsSource` 给出源值绝对值最大的第一个数据点、带符号数值原文、地址和并列数量。按整个引用范围计算，包含隐藏行。检查强调色时可对照 `seriesStyles`。Excel 可能对单独设置了颜色的负值柱反色，即使系列已关闭反色。指定 `point_colors` 会给相应柱单独写明关闭反色。返回 `ok` 表示所查绑定与文件存储值吻合，源公式、外部数据的时效和最终显示需另查。`unverified` 表示缺少缓存或无法静态核对，`issues` 表示发现问题，`no_charts` 表示未找到标准图表。复杂组合图和外链不做自动重建。

## Windows x64 和 Linux 原生会话

用 `with book.native() as live:` 启动隔离的原生引擎。Windows x64 使用随包的 Collabora Office，Linux 使用系统 LibreOfficeKit 和 UNO。只加载工作副本，可用 `live.load(other)` 切换到另一份文档。退出上下文后进程关闭。原生绘图直接检查局部区域，无需先生成整份 PDF。

| 文档 | 用法与范围 |
|---|---|
| Word | `writer_layout()` 查询正文分页、标题和表格，`locate(text)` 查找文字。`refresh_references(output=...)` 按书签刷新已有正文引用和可识别的目录条目，检查 `skipped`。重建整个目录用 `refresh_fields(output=...)`，必须另存并核对成员、域、样式和媒体。Writer 可能重排或改写原有功能。 |
| Excel | `trace(sheet, cell)` 通过 Calc 公式标记追踪跨表引用和直接绝对命名区域。传入 `details=True` 可查看分步引用和数值，`valueSource` 区分引擎值和文件缓存。检查 `unresolved`，并用 `simulate` 试算，观察指定单元格。整本重算用 `recalculate(output=...)`，复用原有缓存回填与审计。用 `render_range(sheet, "A1:D8")` 直接查看选区。 |
| PowerPoint | `render([2])` 绘制指定页，`slide(2)` 读取本机对象。`render_shape(2, number)` 使用原生序号，文件编辑使用 `slides()` 返回的 OOXML 对象 ID。用 `live.title_trials(slide, shape, text, sizes)` 给单段标题试排原字号和指定字号，`shape` 使用文件对象 ID。试排按单页工作副本测量变化像素，`inkBands` 与 `inkHeightEm` 可辅助判断换行。动态域、页码、特效可能有差异。通过独立的 `fontSize` 编辑项修改字号后，重新绘制完整成品中的目标页。 |

原生的 `info()` 提供缺失字体、页面范围和进程号。Writer 物理页序、打印页码和 PDF 页序可能不同。请在同一页码体系里定位和绘制。原生渲染用于检查编辑视图，正式打印仍需查看导出结果。

需要跨工具调用保留进程时，用 `exec_command`（`tty: true`）启动 `<python> -B -X utf8 -u <helpersDirectory>/office.py session <file>`。启动回执的 `operations` 显示当前文档支持的操作和参数。在同一 `session_id` 上用 `control_command` 发送逐行 JSON。例如输入 `{"op":"render","pages":[2]}` 和换行。会话只检查绑定的文件，不能在标准输入执行任意脚本。文件改变后可显式发送 `{"op":"reload"}`，完成后发送 `{"op":"close"}`。命令退出后恢复检查点只恢复数据，不复活进程。

Linux 原生会话需要 `/usr/bin/libreoffice` 所指安装内的 LibreOfficeKit 库、含界面资源的 Writer、Calc 或 Impress，以及与系统 `/usr/bin/python3` 匹配的 UNO 桥。在 Debian 或 Ubuntu 中可使用 `libreoffice-writer`、`libreoffice-calc`、`libreoffice-impress`、`python3-uno`。运行时不需显示器、编译器或开发头文件。精简版即使能转换文件，也可能缺少原生视图资源。宿主和模型不会为此自动安装程序。工作区脚本仍使用随包 Python，系统解释器只运行隔离的引擎适配程序。适配程序通过私有管道通信，不启动 UNO 监听服务。Linux 使用独立的字体配置，将文档运行时附带的 Noto Sans SC 作为中文候选字体提供给引擎，不安装系统字体。已有自定义 `FONTCONFIG_FILE` 的转换进程保留其设置。字体缺失仍可能导致换行和页数变化，Linux 可在绘制后查看 `info()` 的 `fontSubstitutions`（引擎提供时）。

macOS 沿用系统 LibreOffice 转换和重算。各平台均可用 `book.trace` 静态分析 A1 引用。原生会话不可用时会明确报错。

## 文件、重算与预览边界

- **工作副本与防竞态**：原始附件保持只读，模型通过 `source_attachment` 生成工作副本并写入明确目标路径，源文件并发变更会阻止覆盖。
- **Excel 动态数组缓存回填**：重算在私有副本中运行，仅把计算缓存回填至原包副本（完整保留公式、VBA、外链、图表、验证与未知部件）。回填按动态数组元数据更新结果范围、清理缩小后的旧缓存、检测覆盖冲突，并在工作簿内重映射富错误（区分直接溢出、传播溢出与真 `#VALUE!`）；`edit-inputs` 直接更新 OOXML 输入值并清旧缓存，不走普通 `openpyxl` 整本重写以免丢失动态数组元数据。
- **沙箱与进程隔离**：用户点击预览由 Host 在 Windows Job、Linux Bubblewrap 或 macOS 独立进程组内以独立配置和 `SAL_DISABLE_OPENCL` 启动独立的文档转换进程（按源内容 + 组件身份 + helper 版本缓存，取消查看后转换可在时限内完成或超时整树清理）；模型调用文件助手仍留在模型自身的受限命令上下文中。渲染与 OCR 默认输出到命令工作目录 `.tmp/document-previews/` 下的唯一子目录（继承已授权父目录 ACL，长路径使用 Windows 扩展路径清理）。

## 验证入口

原生适配程序由 [Windows 构建流程](collabora/README.md#原生接口构建)生成。在 Windows x64 或已安装上述组件的 Linux 用受管 Python 运行 `plugins/office/test/kit_test.py`（源码测试可在 Linux 追加 `--scripts plugins/office/runtime`），验证同一进程跨格式切换、分块绘制、原生引用追踪、动态试算、字段更新和输入流关闭。

定向运行 `npm run test:app -- <相关测试路径>` 覆盖 `workspace-files-and-runtime.test.ts`、`office-preview-and-authoring.test.ts`、`OfficePreviews.test.tsx` 与 `plugin-author-examples.test.ts`。使用受管 Python 分别运行 `plugins/office/test/helpers_test.py`、`plugins/office/test/artifact_test.py`、`plugins/office/test/quality_test.py`、`plugins/office/test/chart_test.py`、`plugins/office/test/visual_test.py` 和 `plugins/office/test/pdf_helpers_test.py`。Windows 真实转换验收先用 `node plugins/office/build.mjs` 刷新随包脚本，将 `HBS_OFFICE_RUNTIME_PYTHON` 指向已准备好转换组件的受管 Python，设置 `HBS_OFFICE_AUTHORING_SMOKE=1` 后运行 `office-preview-and-authoring.test.ts`。

[公开文档回归](test/fixtures/README.md#public-office-regressions)覆盖八份带摘要的真实样本。指定本地目录后即可离线运行，不调用模型。工作簿的打印分页、幻灯片换行和 Word 页码还需对照实际目标环境。
