# Character reader · 对白阅读器
Install this directory as a local plugin and follow the [service setup](../character-service/README.md). The HTML page calls the provider through its own requirement ID. Use synthetic WAV files for the subtitle example.

For background processing, bind a provider to the `speakers` task separately and allow manual runs in Tasks. Select **Run in background** and wait for the submission to appear. Close the page and reopen it later to view the characters. **Confirm receipt** acknowledges the saved result. The page stores a fingerprint and source revision so retries of unchanged dialogue reuse the original run.

将此目录作为本地插件安装，再按照[服务示例](../character-service/README.md)设置提供方。页面按自身声明的需求 ID 调用提供方。字幕示例请使用合成 WAV。

为“对白角色”任务单独绑定提供方，在任务中心授权手动运行。点击**后台提取**，等提交状态出现后即可关闭页面。再次打开会显示角色名单，点击**确认领取**即可确认这次交付。页面只保存对白摘要指纹和版本号，重复提交相同对白会沿用原运行记录。
