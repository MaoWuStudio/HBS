# Windows x64 文档转换组件

HBS 从 [Collabora Office 源码](https://github.com/CollaboraOnline/online.mirror/tree/6494cb531b8eb2076901bb04a97f9b37376150d6) 构建 HBSOfficeRuntime 和 COConvert。转换器只处理本地工作副本，使用独立配置，不启动完整的桌面编辑器。Linux 和 macOS 的系统渲染器独立维护。

## 构建

使用不含空格的独立工作目录。在 [Windows 上游构建说明](https://www.collaboraoffice.org/post/build-co-windows/) 所述的 VS 2026、Git Bash、MSYS2 和 Strawberry Perl 环境中，按 [来源锁](source-lock.json) 检出主仓库和翻译。下例在 Git Bash 执行，`HBS` 指向本项目根目录，`ROOT` 指向独立编译目录。

```bash
recipe="$HBS/plugins/office/collabora"
cd "$ROOT"
git clone -c core.autocrlf=false -c core.symlinks=true --depth 1 --branch coda-26.04.6.4-2 https://github.com/CollaboraOnline/online.mirror.git src
git -C src sparse-checkout set --no-cone '/*' '!/engine/antivirusDetection.vbs'
git clone -c core.autocrlf=false --depth 1 --branch coda-26.04.6.4-2 https://gerrit.collaboraoffice.com/translations src/engine/translations
git -C src apply --check "$recipe"/patches/*.patch
git -C src apply "$recipe"/patches/*.patch
mkdir -p build external
cd build
```

此检出方式省略上游可选的 EICAR 探测，保留系统防病毒设置。四份补丁分别处理 xmlsec 源文件编码、HarfBuzz 的 MSVC 环境、NSS 清单编码以及软件物料清单中的产品名。编译目录的 `build/autogen.input` 使用以下配置，替换 Perl 与外部依赖缓存目录。

```text
--with-distro=CODAWindows
--host=x86_64-pc-cygwin
--with-visual-studio=2026
--with-strawberry-perl-portable=<Perl 目录>
--with-external-tar=<外部依赖缓存目录>
--with-lang=en-US zh-CN zh-TW
--with-product-name=HBSOfficeRuntime
--with-vendor=MaoWuStudio
--without-branding
```

在 `build` 下执行以下命令。转换目标沿用上游的引擎与配置生成步骤，单独编译 Release x64 的 COConvert。

```bash
"$ROOT/src/windows/coda/build/autogen.sh"
make -f Makefile -f "$recipe/hbs-converter.mk" CONFIG=Release PLATFORM=x64 APP_NAME=HBSOfficeRuntime VENDOR=MaoWuStudio hbs-converter
```

## 原生接口构建

`node plugins/office/build.mjs` 在 Windows x64 上用 Visual Studio 的 x64 C++ 工具链和 Windows SDK 编译 [COKit 适配程序](kit-worker.cpp)。它使用已核验组件的 `mergedlo.dll` 和运行时库，沿用同一份源码标签。原离线转换器归档、组件锁和发布附件保持不变。

- [构建脚本](build-kit.mjs)直接读取仓库中的 [COKit.hxx](../../../third_party/collabora/COKit.hxx)，不访问网络。该文件是[上游同一提交的原件](https://github.com/CollaboraOnline/online.mirror/blob/6494cb531b8eb2076901bb04a97f9b37376150d6/engine/include/COKit/COKit.hxx)，保留 MPL-2.0 声明和 LF 换行。构建时核对引擎提交和 SHA-256，缺失或不匹配时停止。
- COKit 使用版本相关的 C++ 虚函数接口。更新引擎时同步复核头文件、提交、MSVC 运行库 ABI、脚本和原生测试。源提交不匹配则构建失败，运行时锁摘要不匹配则适配程序拒绝加载引擎。
- 固定的 [UNO 操作](kit-operations.mjs) 随程序一起编译。用户的文本、工作表名和单元格内容以 JSON 数据传入。子进程通过私有标准输入输出与调用脚本交互，不监听端口，不发放跨任务句柄。

## 打包与验收

词典、字体和旧版源码地址的对应关系见[组件来源与许可](../../../third_party/collabora/SOURCE.md)。打包时保留原始物料清单，移除授权未明的瓜拉尼语拼写词典及印尼语、俄语断词数据和相应注册项。缺少自动断词数据会改变部分文档换行，可能影响分页。韩语词典的生成源码随组件分发，按来源锁下载，打包脚本校验 SHA-256。

在 HBS 仓库根目录调用 Python 3.11 以上版本，提供对应的 Visual Studio 2026 x64 零售 CRT 目录及其再分发说明。脚本核对提交、实际改动、补丁、工具链配置与 CRT 散列，排除合并库占位文件，归档转换器、引擎数据、软件物料清单、补丁、修改后的源文件与许可说明。

```powershell
$source = (Get-Content -Raw plugins/office/collabora/source-lock.json | ConvertFrom-Json).koreanDictionarySource
$dir = New-Item -ItemType Directory -Force build/document-components/sources
Invoke-WebRequest -Uri $source.url -OutFile (Join-Path $dir.FullName $source.filename)
python -B plugins/office/collabora/package-runtime.py "<独立编译目录>\build" --crt "<Microsoft.VC145.CRT 目录>" --notice "<Redist.txt 路径>"
node plugins/office/build.mjs
```

默认核对[运行时锁](../runtime/collabora-lock.json)，保留现有同名异内容归档。重新编译可能改变二进制摘要。更新组件时使用新的组件修订号和独立输出目录，复核来源后以 `--write-lock` 生成候选锁。检查 Word 分页、幻灯片、表格重算、动态数组、错误传播及宏部件保留。发布时从该批验证过的文件中选取与运行时锁一致的 ZIP，不混入官方快照或旧组件。

Windows 构建只打包锁中指定的 `build/document-components/` 下的 ZIP。首次解压校验归档，复用前按清单核验全部文件。对外分发前核对源码可获取性、许可证、品牌素材、第三方声明与最终包内容。
