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

## 文件、重算与预览边界

- **工作副本与防竞态**：原始附件保持只读，模型通过 `source_attachment` 生成工作副本并写入明确目标路径，源文件并发变更会阻止覆盖。
- **Excel 动态数组缓存回填**：重算在私有副本中运行，仅把计算缓存回填至原包副本（完整保留公式、VBA、外链、图表、验证与未知部件）。回填按动态数组元数据更新结果范围、清理缩小后的旧缓存、检测覆盖冲突，并在工作簿内重映射富错误（区分直接溢出、传播溢出与真 `#VALUE!`）；`edit-inputs` 直接更新 OOXML 输入值并清旧缓存，不走普通 `openpyxl` 整本重写以免丢失动态数组元数据。
- **沙箱与进程隔离**：用户点击预览由 Host 在 Windows Job、Linux Bubblewrap 或 macOS 独立进程组内以独立配置和 `SAL_DISABLE_OPENCL` 启动独立的文档转换进程（按源内容 + 组件身份 + helper 版本缓存，取消查看后转换可在时限内完成或超时整树清理）；模型调用文件助手仍留在模型自身的受限命令上下文中。渲染与 OCR 默认输出到命令工作目录 `.tmp/document-previews/` 下的唯一子目录（继承已授权父目录 ACL，长路径使用 Windows 扩展路径清理）。

## 验证入口

定向运行 `npm run test:app -- <相关测试路径>` 覆盖 `document-runtime`、`office-file-preview`、`office-layout-preview`、`OfficeFileViewer`、`OfficePreviewSwitcher` 与技能发现测试；Python helper 回归使用受管 Python 运行 `plugins/office/test/helpers_test.py` 与 `plugins/office/test/pdf_helpers_test.py`。
