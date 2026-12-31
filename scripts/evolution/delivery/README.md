# 离线 HTML 交付评测

四条合成需求取自公开成品的使用场景。网站参考 [壁纸工具](https://manus.im/marketplace/templates/custom-phone-wallpaper-maker) 和 [Dayfold](https://manus.im/marketplace/templates/dayfold-yearbook)，课件参考 [噪声控制](https://manus.im/tools/presentation-templates/noise-control-methods) 和 [城市构成](https://manus.im/tools/presentation-templates/playing-with-geometric-forms)。题目经过中文化和离线交付改编，不能用于推算其他平台的生成速度。

1. 每条需求开新旁聊。固定模型、并发和完成时限。要求交付单个可离线使用的新 HTML 文件，每次用不同文件名。不要安装软件或访问其他会话、资料和已有浏览器。
2. 在隔离、断网且无真实用户数据的浏览器中打开副本。桌面 1280×720 和手机 390×844 各做一次。导入 `inspect.mjs`，在页面上下文运行 `await page.evaluate(inspectDelivery, 'site')` 或 `await page.evaluate(inspectDelivery, 'slides')`。课件按右键逐页检查，再用左键返回。只返回计数和问题类型，不上传数据，不在聊天或模型路径中执行。检查器适用于常见的单页放映结构。空问题列表不代表合格。
3. 实测保存后立即刷新、跨年日期、选择与导出。核实 PNG 尺寸和配置往返。课件按作者纸张设置打印，核对比例、页数和每页可见内容。还要复核题解、标注、资料适用范围及数字一致性。可用 `slide-sample.html` 单独校准翻页、溢出警告和两页打印，提供给模型的实验单列。
4. 分开记录 Insights 的执行终态与验收判断。保留失败和中间文件，二次修订另计用时和 Token。首个工具只是诊断指标。

通用交付提示仅用于实验。默认关闭。在开放模式控制器设置 `CASSIA_HTML_DELIVERY=1` 才会给符合条件的独立 HTML 请求加建议。控制器启动前移除变量即可恢复默认。运行以下无真实模型回放可核对两种状态。

```sh
bash scripts/evolution/test-local.sh --replay
CASSIA_HTML_DELIVERY=1 bash scripts/evolution/test-local.sh --replay
```
