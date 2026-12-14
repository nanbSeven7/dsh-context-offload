# dsh-context-offload

一个 DeepSeek Harness 插件。工具返回的内容太长时，它把完整输出写到本地文件，只把开头和结尾交给模型，并附上文件路径和行号——模型需要细节时自己按行号去读。

让对话在变长的时候，节省时间和token。

当前版本 0.2.1。

## 为什么

上下文越长，后续步骤越容易被无关内容拖慢。常见做法是等快满了再做摘要，但摘要丢掉的东西找不回来。

这个插件换个做法：在内容进入上下文之前就处理。原文完整保存在磁盘上，随时可以读回来，所以没有信息损失。

## 安装

```bash
dsh plugin --profile <profile> add link:/path/to/dsh-context-offload
```

装完重启 DSH 生效。

也可以手动装：把目录链接到 profile 的 `node_modules/` 下，并在该 profile 的 `package.json` 里，`dependencies` 和 `dsh.profile.bundles` 各加一条 `dsh-context-offload`。

卸载就是删掉这几处，重启。

## 它做什么

监听宿主的 `tools/post-execute`。工具执行完后，如果返回的文本超过阈值（默认 8192 字符），就把全文写进 `~/.dsh/context-offload/`，然后把交给模型的内容换成：

- 开头若干行
- 结尾若干行
- 中间省了多少行
- 落盘文件的路径，以及被省略的行号区间

模型拿着这些就能用 `read(offset, limit)` 或 `grep` 回到省略的部分，不用重新读一遍全文。

结果本来就短、或者这个工具调用失败了，就原样放行，不做处理。

两种输入分别处理：

- `read` 工具的返回（带 `<path>`、`<content>`、行号和续读页脚）会被解析，行号用源文件的真实行号，页脚也保留
- 其他文本按普通文本的行号处理

## 模型看到的样子

```
[dsh-context-offload] read 这一页已压缩：本来返回第 1-1050 行（53655 字节），现在只留头尾。
源文件：C:\...\mid-log.txt
页快照：C:\Users\...\.dsh\context-offload\20261214-184409-901-read-....log
注意：这里指 read 本次返回的那一页，不是整个文件。要看被省略的中间段，用 grep 定位后 read(offset=...)。

--- 第 1-16 行 ---
1: row 0001 ...
...
--- 已省略第 17-1014 行（共 998 行）---

--- 第 1015-1050 行 ---
...
(Output capped. Showing lines 1-1347. Use offset=1348 to continue.)
[dsh-context-offload] 以上为截断视图，不要重新完整读取同一来源；先按上面的行区间或 grep 结果定位。
```

## 实测

在 headless profile 上跑真实模型，同一个任务开关插件各跑 3 轮：

| 场景 | 关 | 开 | 降幅 |
|---|---|---|---|
| 单页 49KB / 1050 行 | 46139 | 25964 | -43.7% |
| 多页 224KB / 4000 行（先整读再找中间行） | 43929 | 21338 | -51.4% |

步数和答案都一致。落盘文件和读到的内容逐字节相同。按锚点回读也验证过：整读完拿到锚点，然后用 `read(offset=2371, limit=1)` 精确命中第 2371 行。

这些数字是“工具结果本来会进上下文”的那部分节省，不等于任务总成本同比例下降。

## 配置

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_OFFLOAD_ENABLED` | `1` | 设 `0` 关掉整个插件 |
| `DSH_OFFLOAD_MAX_CHARS` | `8192` | 超过这个字符数才处理 |
| `DSH_OFFLOAD_HEAD_RATIO` | `0.3` | 头部预算占 `MAX_CHARS` 的比例 |
| `DSH_OFFLOAD_TAIL_RATIO` | `0.5` | 尾部预算占 `MAX_CHARS` 的比例 |
| `DSH_OFFLOAD_MAX_LINE_CHARS` | `400` | 单行最多保留多少字符 |
| `DSH_OFFLOAD_DIR` | `~/.dsh/context-offload` | 落盘目录 |
| `DSH_OFFLOAD_PRUNE` | `1` | 设 `0` 关闭 7 天清理 |

通常只需要调 `DSH_OFFLOAD_MAX_CHARS`。注意 `read` 工具自己一页最多返回约 51KB，阈值设得比这更大，等于对这个工具不生效。

## 怎么确认它在工作

看模型回答是看不出来的：插件没加载和任务用不上，表面一模一样。可靠的信号只有落盘目录：

```powershell
(Get-ChildItem "$env:USERPROFILE\.dsh\context-offload" -Filter "*.log").Count
```

让它读一次大文件，这个数字必须变大；不变就是没加载。

加载失败可以这样查：

```bash
dsh --profile <name> --dump-config | Select-String context-offload
```

或者用 headless 跑一次，看 stderr 有没有 `skipping profile bundle`。

有个坑：用 PowerShell 的 `Set-Content -Encoding UTF8` 改 `package.json` 会写入 BOM，JSON 解析失败，这个 bundle 会被静默跳过——而且不报错。改完可以用下面这句检查：

```powershell
[System.IO.File]::ReadAllBytes("package.json")[0] -eq 0xEF
```

返回 `True` 就说明中招了。改用编辑器保存，或者 `[System.IO.File]::WriteAllText($p, $text, [System.Text.UTF8Encoding]::new($false))`。

## 测试

```bash
node test/selftest.mjs    # 18 项断言，覆盖截断、read 形状、放行、幂等、链式防护、索引
node test/failopen.mjs    # 落盘目录不可用时必须原样放行
node test/e2e.mjs         # 真实大日志，验证锚点与行区间
```

三个脚本都不依赖 DSH 运行时，直接驱动插件注册的监听器。

## 限制

- 只处理 `tools/post-execute` 能看到的工具结果。系统提示、工具 schema、超长的用户消息管不到。
- `read` 自己会分页（约 51KB / 2000 行），所以读大文件本来就要多轮 offset。插件只在单页内省上下文，不替代分页。
- 落盘路径是本机的，会话搬到别的机器会失效（内容还能从 session log 重建）。
- 不做语义压缩，不判断哪些内容重要。
- 落盘文件 7 天后自动清理，要留久一点就设 `DSH_OFFLOAD_PRUNE=0`。

## 背景

宿主自带 `dsh-compaction-basic` 做兜底压缩，这个插件不替代它，只是让它在正常使用中尽量不触发。

## 版本记录

**0.2.1** — 修了一个链式压缩的问题：模型去读一个已经落盘的快照文件时，会被再次压缩，生成“快照的快照”，而且每跳都丢掉更多头尾。现在目标路径在落盘目录里就直接返回原文。

**0.2** — 三个从真实宿主实验里发现的缺陷：

1. 把 `read` 的一页当成整个文件。`read` 自身有 51200 字节的上限，一页只有约 450 行。旧版说“全文已落盘”，行号也用文本行号而不是文件行号，模型回读会偏位。现在按 `read` 的返回结构解析，行号用真实行号。
2. 头尾按行数切，长行文件下截断后反而更大（3000 行 × 120 字符时产出约 14KB，超过 8KB 的阈值）。改成按字符预算，单行也截到 400 字符。
3. 头部、尾部的预算和阈值脱钩，加起来会超过阈值。改成从 `MAX_CHARS` 按比例派生，并加了一条“压缩后没明显变小就原样放行”的检查。
