# format 0.2.2 许可正文的来源

`format@0.2.2` 由 Sami Samhuri 发布。npm 原包没有单独的 LICENSE 文件，但其 `package.json` 的旧式 `licenses` 字段明确声明 MIT，并指向 `http://sjs.mit-license.org`；原包 Readme 的 License 段同样链接该地址，并写有：

> Copyright 2010 - 2014 Sami Samhuri sami@samhuri.net

本目录的 [UPSTREAM-Readme.md](UPSTREAM-Readme.md) 保留原包 Readme 字节。npm registry 的准确版本元数据指定 gitHead `4f898096759776b7c84fa7a25b13c923dadfe46e`。实际下载的 npm tarball SHA512 与 HBS lock 一致；tarball 的 Readme、format.js 与该固定 Git 提交及本机安装文件逐字节一致。

## 指定许可站点的实际条文

本轮不能取得 `sjs.mit-license.org` 的在线渲染页面，因此转而读取该许可服务自己的公开源码仓库，固定提交为 `73ebb8ca1e2280883e92498e18fcdb1c633c226c`：

- [users/sjs.json](https://github.com/remy/mit-license/blob/73ebb8ca1e2280883e92498e18fcdb1c633c226c/users/sjs.json) 将 sjs 子域对应到 Sami Samhuri、`http://samhuri.net` 和 `sami@samhuri.net`，与 format 包中的作者／邮箱／主页相符；原文件保存在 [license-site-sjs.json](license-site-sjs.json)。
- [lib/load-user.js](https://github.com/remy/mit-license/blob/73ebb8ca1e2280883e92498e18fcdb1c633c226c/lib/load-user.js) 按请求 hostname 的第一段读取同名 users JSON，并以 MIT 为默认许可；sjs 的配置没有覆盖此项。
- [routes/get.js](https://github.com/remy/mit-license/blob/73ebb8ca1e2280883e92498e18fcdb1c633c226c/routes/get.js) 选择 `licenses/MIT.ejs` 并将用户版权信息代入；[MIT.ejs 原模板](https://github.com/remy/mit-license/blob/73ebb8ca1e2280883e92498e18fcdb1c633c226c/licenses/MIT.ejs) 包含完整授权、保留通知条件和免责正文。原模板保存在 [license-site-MIT.ejs](license-site-MIT.ejs)。
- [lib/load-options.js](https://github.com/remy/mit-license/blob/73ebb8ca1e2280883e92498e18fcdb1c633c226c/lib/load-options.js) 的默认年份是请求时的当前年。这种动态值没有用于本目录旧版本的版权行。

## 随包 LICENSE 的组装方式

[LICENSE](LICENSE) 是一个明确标识的**组装件**：版权行逐字取自 format 0.2.2 的原 Readme；其后的三段条文取自上述实际指定站点的 MIT HTML 模板，仅将 HTML 布局空白转成普通文本段落，保留原词句和标点。没有新增版权人、改写条款或把年份延长到当前年；也没有将该文件冒称为 npm 原包自带的 LICENSE 或成功下载的在线页面。

[provenance.json](provenance.json) 保存版本、npm integrity、固定源 URL、各原始输入 SHA256 和组装后 LICENSE SHA256。上层清单将该文件的 origin 标为 `assembled-from-designated-author-license-site`。这条对应链使用的是 format 自己声明并指定的作者许可站点，而非其他项目作者的 MIT 通知。

当前生产依赖路径由 `npm explain format --json` 核实：HBS 的 remark-frontmatter 5.0.0，经 micromark-extension-frontmatter 2.0.0、fault 2.0.1 引入 format 0.2.2；mdast-util-frontmatter 2.0.1 也通向同一扩展。此许可材料收尾没有改动依赖或产品行为。
