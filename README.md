# dsh-context-offload

把过大的工具结果挡在模型上下文之外：全文落盘，只留头/尾和一个能精确命中的回读锚点。

这是「入口过滤层」的唯一实现。它解决的是同一个问题：**同样省 10k token，事后压缩有损、不可逆、会累积漂移；写入前拦截成本为零、无损、原文永远可回读。**

版本：**0.2.1**（基于真实宿主实验修正，见「v0.2 修正」）。

## 工作原理

在 `tools/post-execute` 瀑布末端做一件事：

```
结果文本 > 阈值（默认 8KB）
  ├─ 全文逐字节落盘到 ~/.dsh/context-offload/<时间>-<工具>-<callId>.log
  └─ 模型看到：按字符预算的头 + 尾 + 行号锚点
```

分两条路径：

- **`read` 工具的结构化页**（`<path>/<content>` + `N: 行` + 页脚）→ 按**文件真实行号**裁剪，并保留 read 自己的 `Use offset=...` 续读页脚
- **任意其它文本** → 按文本行号裁剪

## 实测数据（真实宿主，headless profile）

| 场景 | 结果 |
|---|---|
| 49KB / 1050 行 `read`（3 轮 A/B） | 平均 totalTokens **45813 → 25875（-43.5%）**，步数 3/3，答案一致 |
| 56KB `read` | 53655 → **7009 字符**，步数 3/3，答案一致 |
| 锚点回读 | 整读→锚点→`read(offset=3721, limit=10)` 精确命中第 3721 行（3 步） |
| 落盘无损 | 落盘副本与读到的内容逐字节一致 |

> 注意：这些是「工具结果本来就该进上下文」的节省，不等于端到端任务成本同比。最大收益出现在工具结果确实很大时。

## 上下文里长什么样（read 形状）

```
[dsh-context-offload] read 这一页已压缩：本来返回第 1-1050 行（53655 字节），现在只留头尾。
源文件：C:\...\mid-log.txt
页快照：C:\Users\30852\.dsh\context-offload\20261214-184409-901-read-....log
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

关键：**行号是源文件的真实行号**，所以下一轮可以直接 `read(offset, limit)` 或 `grep -n` 精确命中。

## 关键设计决定

| 决定 | 理由 |
|---|---|
| 替换 `content` 而非 `value` | 替换 value 要重跑 output schema 校验和 render；这里只是投影层瘦身 |
| 下游已用 `value` 时让位 | 宿主禁止同时返回两者（抛 `TypeError`） |
| 失败结果不截断 | 报错的尾部往往就是关键信息 |
| 落盘失败原样放行 | 宁可占上下文也不能丢信息（fail-open） |
| 已含锚点不二次处理 | 幂等，避免重复落盘 |
| 头尾按**字符预算**切（非行数） | 长行文件里「40+80 行」可能比阈值还大，截断完反而更胖 |
| 保留 read 的续读页脚 | 否则模型不知道下一页的 offset 从哪开始 |
| 识别 read 形状，按真实行号描述 | 否则会把「页内第 41 行」说成「文件第 41 行」 |
| 压缩后无明显变小时原样放行 | 包装文字本身有成本（`> maxChars` 或 `> 90%` 原文长度则放弃） |
| 索引串行写入 | 并发工具调用不能互相覆盖 `index.md` |
| **读自己的快照不压缩** | 否则会产生「快照的快照」，每跳丢掉更多头尾，回读能力被逐层剥夺（v0.2.1） |

## v0.2.1 修正（真实宿主实验）

**链式压缩**：模型若去 `read` 一个已落盘的快照文件，会再次被压缩，
产出「快照的快照」（实测 54.7KB），并且 `target` 指向上一份快照。
现在按路径判断：目标落在 `DSH_OFFLOAD_DIR` 内就直接放行，原样返回。
实测（读一个 55.9KB 快照）：修复前生成新快照；修复后文件数不变、返回原文 55577 字符、无锚点。

## v0.2 修正（来自真实宿主实验）

初版 0.1 的三个实测缺陷，均已修：

1. **把 read 的页当成全文**。read 自身有 `readMaxBytes=51200` 上限，一页只有约 450 行。
   v0.1 却说「全文已落盘」，并把行号算成「文本行号」而非文件行号 → 模型回读偏位。
   现在按 read 的结构解析，声明「这是页快照，不是整个文件」，行号用真实行号。
2. **头尾按行数切 → 长行文件下截断无效**。3000 行 × 120 字符时产物约 14KB > 8KB 阈值。
   改为字符预算（`maxChars` 的 30% / 50%），并对单行做 400 字符截断。
3. **预算与阈值脱钩**。头 2KB + 尾 3KB + 包装文字会突破 `maxChars`。
   改为由 `maxChars` 派生（`DSH_OFFLOAD_HEAD_RATIO` / `TAIL_RATIO`），并加「没变小就不换」的安全阀。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DSH_OFFLOAD_ENABLED` | `1` | 设 `0` 完全禁用（A/B 实验用） |
| `DSH_OFFLOAD_MAX_CHARS` | `8192` | 超过此字符数才处理 |
| `DSH_OFFLOAD_HEAD_RATIO` | `0.3` | 头部预算占 maxChars 比例 |
| `DSH_OFFLOAD_TAIL_RATIO` | `0.5` | 尾部预算占 maxChars 比例 |
| `DSH_OFFLOAD_MAX_LINE_CHARS` | `400` | 单行保留上限 |
| `DSH_OFFLOAD_DIR` | `~/.dsh/context-offload` | 落盘目录 |
| `DSH_OFFLOAD_PRUNE` | `1` | 设 `0` 关闭 7 天过期清理 |

调参建议：**只动 `MAX_CHARS`**。8KB ≈ 2k token 是起点。注意 read 单页最大约 51KB，
所以阈值设得比这更大就等于对本文件不生效。

## 安装

- desktop profile：junction + `package.json` 的 `dependencies` 与 `dsh.profile.bundles` 各一条
- headless profile：`dsh plugin --profile headless add link:...` 已验证可用（实验用）

**重启 DSH 后生效。**

卸载：删掉两处条目 + junction，重启。

## 测试

```bash
node test/selftest.mjs    # 18 项断言：通用截断 / read 形状 / 放行 / 幂等 / 链式防护 / 索引
node test/failopen.mjs    # 落盘目录不可用时必须原样放行
node test/e2e.mjs         # 真实 4523 行日志，验证锚点与行区间精确回读
```

还有一组真实宿主实验（在 workspace `.tmp/` 下）：
`ab_experiment3.mjs`（A/B 单轮）、`ab_repeat.mjs`（3 轮均值）、`anchor_test2.mjs`（锚点回读）。

## 怎么确认插件在工作

只看模型回答**看不出来**——「插件没加载」和「任务用不上」表面完全一样。唯一可靠信号是落盘目录：

```powershell
(Get-ChildItem "$env:USERPROFILE\.dsh\context-offload" -Filter "*.log").Count
```

问一次大文件，这个数必须**增加**；不增就是没加载。

排查加载失败：`dsh --profile <name> --dump-config | Select-String context-offload` 看配置合成里有没有它，
或用 headless 跑一次看 stderr 有没有 `skipping profile bundle`。

⚠️ **改 `package.json` 时不要用 PowerShell 的 `Set-Content -Encoding UTF8`**——它会写入 BOM，
导致 JSON 解析失败、bundle 被静默跳过、整个插件不加载，而且**没有任何报错**。
用 `[System.IO.File]::WriteAllText($p, $text, [System.Text.UTF8Encoding]::new($false))` 或编辑器保存。

## 已知限制

- **只覆盖 `tools/post-execute` 能看到的工具结果**。系统提示、工具 schema、单条超大的用户消息不在范围内。
- **read 自动分页**：read 自己就有 51KB / 2000 行上限，所以「整读大文件」本身就要多轮 offset。
  插件只在单页范围内省上下文，不能替代分页。
- **`.tmp` 里的 `meta.lines` 仍在 session log 里**：模型看不到（已实测 `request/context` 无此字段），
  但它确实在磁盘上占用空间，重启重放时会读到。
- **落盘路径是本机的**。跨机器迁移会话会失效（内容本身还能从 session log 重建）。
- **不做语义压缩**。它不判断哪些细节重要——那是 `state.md` 的职责。
- **7 天后自动清理**。需长期留存设 `DSH_OFFLOAD_PRUNE=0`。

## 它不做什么

- 不替你决定哪些信息该记下来（那是 `state.md` 和你的判断）
- 不替代宿主的 `dsh-compaction-basic`（那是兜底，本插件让它尽量不触发）
- 不判断任务该不该拆给子代理

按设计，压缩的最佳时机是内容还没进来的时候。这里只负责那一半。
