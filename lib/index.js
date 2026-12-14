/**
 * dsh-context-offload — 入口过滤层（无损、可逆）。
 *
 * 设计判据：信息是在进入上下文之前被拦住，还是进入之后被压缩。
 * 后者有损、不可逆、会累积漂移；前者成本为零且原文永远可回读。
 * 本插件只做前者：工具结果超过阈值时，把全文落到磁盘，只留
 * 头部 + 尾部 + 一个能直接命中的回读锚点。
 *
 * v0.2 修正（来自真实宿主实验）：
 *   1. `read` 工具的返回是带行号的结构化页（<path>/<content> + 页脚），
 *      而且它自己就会按 readMaxBytes(51200) 分页。v0.1 把整段文本当成
 *      普通文本计数，导致行号是「文本第几行」而不是「文件第几行」，
 *      并且谎称「全文已落盘」——落盘的其实只是那一页。
 *      现在：识别 read 结构，按真实行号描述范围，并说明这是页快照。
 *   2. 头尾按行数切会在长行文件里产出比阈值还大的结果（40+80 行 ×120 字符
 *      ≈ 14KB > 8KB 阈值）。现在改为按字符预算切，并对超长行做单行截断。
 *   3. 保留 read 自带的续读页脚（offset=...），否则模型不知道下一页从哪开始。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-context-offload'
export const inject = ['tools']

const DEFAULT_MAX_CHARS = 8 * 1024
const DEFAULT_MAX_LINE_CHARS = 400
const ANCHOR_MARK = '[dsh-context-offload]'
const RETAIN_DAYS = 7

const READ_FOOTER = /^\((?:Output capped\. Showing lines \d+-\d+\. Use offset=\d+ to continue\.|Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)$/

function harnessHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function offloadRoot() {
  return process.env.DSH_OFFLOAD_DIR || path.join(harnessHome(), 'context-offload')
}

/** 目标路径是否落在落盘目录内（规范化后比较，跨平台分隔符一致）。
 *  必须用原始参数值而非截断后的展示值，否则长路径会因 "…" 而判错。 */
function targetInsideRoot(args, root) {
  if (!args || typeof args !== 'object') return false
  for (const key of ['file_path', 'path']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() && isInsideRoot(value, root)) return true
  }
  return false
}

/** 目标路径是否落在落盘目录内（规范化后比较，跨平台分隔符一致）。 */
function isInsideRoot(target, root) {
  try {
    const rel = path.relative(path.resolve(root), path.resolve(target))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  } catch {
    return false
  }
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** 从 tool 结果内容里取出纯文本，非文本块按占位符计长。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string'
      ? block.text
      : `[${block?.type ?? 'unknown'} content]`))
    .join('\n')
}

function safeSlug(value) {
  return String(value ?? 'tool').replace(/[^\w.-]+/g, '_').slice(0, 60)
}

function stamp(ms) {
  const d = new Date(ms)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
}

function truncateLine(text, max) {
  return text.length > max ? `${text.slice(0, max)} …[+${text.length - max} chars]` : text
}

/* ------------------------------------------------------------------ *
 * read 工具的结构化返回
 * ------------------------------------------------------------------ */

/**
 * 识别 `read` 工具的输出形状：
 *   <path>...</path> / <type>file</type> / <content> / N: 文本 ... / (页脚) / </content>
 * 返回 null 表示不是这个形状，走通用分支。
 */
function parseReadResult(text) {
  const lines = text.split('\n')
  if (!/^<path>.*<\/path>$/.test(lines[0]?.trim() ?? '')) return null
  const openIdx = lines.findIndex((l) => l.trim() === '<content>')
  if (openIdx < 0) return null
  const closeIdx = lines.lastIndexOf('</content>')
  const body = lines.slice(openIdx + 1, closeIdx >= 0 ? closeIdx : lines.length).slice()
  while (body.length && body[body.length - 1].trim() === '') body.pop()

  let footer = ''
  if (body.length && READ_FOOTER.test(body[body.length - 1].trim())) footer = body.pop().trim()

  const numbered = []
  for (const line of body) {
    const m = /^(\d+): (.*)$/.exec(line)
    if (m) numbered.push({ n: Number(m[1]), text: m[2] })
  }
  if (numbered.length < 4) return null

  // 页码必须连续，否则不是我们认识的结构
  for (let i = 1; i < numbered.length; i++) {
    if (numbered[i].n !== numbered[i - 1].n + 1) return null
  }

  const pathLine = lines[0].trim().replace(/^<path>/, '').replace(/<\/path>$/, '')
  return { sourcePath: pathLine, numbered, footer }
}

/** 按字符预算取头部若干行，返回 { n, line }。 */
function pickHead(items, budget, maxLine) {
  const out = []
  let used = 0
  for (const it of items) {
    const line = `${it.n}: ${truncateLine(it.text, maxLine)}`
    if (used + line.length + 1 > budget) break
    out.push({ n: it.n, line })
    used += line.length + 1
  }
  return out
}

/** 按字符预算取尾部若干行（保持原顺序），返回 { n, line }。 */
function pickTail(items, budget, maxLine) {
  const out = []
  let used = 0
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    const line = `${it.n}: ${truncateLine(it.text, maxLine)}`
    if (used + line.length + 1 > budget) break
    out.unshift({ n: it.n, line })
    used += line.length + 1
  }
  return out
}

function buildReadReplacement({ parsed, snapshot, head, tail, chars }) {
  const { numbered, footer, sourcePath } = parsed
  const first = numbered[0].n
  const last = numbered[numbered.length - 1].n
  const omittedFrom = head.length ? head[head.length - 1].n + 1 : first
  const omittedTo = tail.length ? tail[0].n - 1 : last
  const omitted = Math.max(0, omittedTo - omittedFrom + 1)

  const out = [
    `${ANCHOR_MARK} read 这一页已压缩：本来返回第 ${first}-${last} 行（${chars} 字节），现在只留头尾。`,
    `源文件：${sourcePath}`,
    `页快照：${snapshot}`,
    `注意：这里指 read 本次返回的那一页，不是整个文件。要看被省略的中间段，用 grep 定位后 read(offset=...)。`,
    '',
    `--- 第 ${first}-${head.length ? head[head.length - 1].n : first} 行 ---`,
    ...head.map((h) => h.line),
    '',
    `--- 已省略第 ${omittedFrom}-${omittedTo} 行（共 ${omitted} 行）---`,
    '',
    `--- 第 ${tail.length ? tail[0].n : last}-${last} 行 ---`,
    ...tail.map((h) => h.line),
    '',
  ]
  if (footer) out.push(footer)
  out.push(`${ANCHOR_MARK} 以上为截断视图，不要重新完整读取同一来源；先按上面的行区间或 grep 结果定位。`)
  return out.join('\n')
}

function buildGenericReplacement({ head, tail, total, headCount, tailCount, omittedFrom, omittedTo, omitted, file, chars }) {
  return [
    `${ANCHOR_MARK} 输出过大（${total} 行 / ${chars} 字节），全文已落盘。`,
    `回读锚点：${file}`,
    `行区间：全文 1-${total}；下面给出第 1-${headCount} 行和第 ${omittedTo + 1}-${total} 行。需要全文时用 read 读取该文件，或 grep 该文件后按行区间读取。`,
    '',
    `--- 前 ${headCount} 行 ---`,
    ...head.map((h) => h.line),
    '',
    `--- 已省略第 ${omittedFrom}-${omittedTo} 行（共 ${omitted} 行）---`,
    '',
    `--- 后 ${tailCount} 行（从第 ${omittedTo + 1} 行起）---`,
    ...tail.map((h) => h.line),
    '',
    `${ANCHOR_MARK} 以上为截断视图，不要重新完整读取同一来源；先按上述行区间或 grep 结果定位。`,
  ].join('\n')
}

function indexLine(entry) {
  return [
    `- ${entry.file}`,
    `| tool=${entry.tool}`,
    `| lines=${entry.lines}`,
    `| bytes=${entry.bytes}`,
    `| at=${entry.at}`,
    `| target=${entry.target}`,
  ].join(' ')
}

export function apply(ctx) {
  const maxChars = num(process.env.DSH_OFFLOAD_MAX_CHARS, DEFAULT_MAX_CHARS)
  // 头尾预算是 maxChars 的分配，而不是各自独立的常量：
  // 否则「头 2KB + 尾 3KB + 包装文字」会超过阈值，截断后反而更大。
  const headBudget = Math.floor(maxChars * num(process.env.DSH_OFFLOAD_HEAD_RATIO, 0.3))
  const tailBudget = Math.floor(maxChars * num(process.env.DSH_OFFLOAD_TAIL_RATIO, 0.5))
  const maxLineChars = num(process.env.DSH_OFFLOAD_MAX_LINE_CHARS, DEFAULT_MAX_LINE_CHARS)
  const enabled = process.env.DSH_OFFLOAD_ENABLED !== '0'
  const pruneEnabled = process.env.DSH_OFFLOAD_PRUNE !== '0'

  const root = offloadRoot()
  const indexFile = path.join(root, 'index.md')
  let ready = null
  let writeChain = Promise.resolve()

  async function ensureRoot() {
    if (!ready) {
      ready = fsp.mkdir(root, { recursive: true }).catch((error) => {
        ready = null
        throw error
      })
    }
    return ready
  }

  /** 串行化索引写入：并发工具调用不能互相覆盖 index.md。 */
  function appendIndex(entry) {
    writeChain = writeChain.then(async () => {
      await ensureRoot()
      let existing = '# context-offload 索引\n\n> 每条一行：落盘路径 | 工具 | 行数 | 字节 | 时间 | 原始目标\n\n'
      try {
        existing = await fsp.readFile(indexFile, 'utf8')
      } catch {}
      await fsp.writeFile(indexFile, `${existing}${indexLine(entry)}\n`, 'utf8')
    }).catch((error) => {
      ctx.logger?.warn?.(`[context-offload] 索引写入失败: ${String(error)}`)
    })
    return writeChain
  }

  /** 顺手清理过期落盘文件，避免无限增长。失败不影响主流程。 */
  async function pruneOnce() {
    if (!pruneEnabled) return
    const cutoff = Date.now() - RETAIN_DAYS * 24 * 60 * 60 * 1000
    try {
      const names = await fsp.readdir(root)
      for (const entry of names) {
        if (entry === 'index.md') continue
        const full = path.join(root, entry)
        try {
          const info = await fsp.stat(full)
          if (info.isFile() && info.mtimeMs < cutoff) await fsp.rm(full, { force: true })
        } catch {}
      }
    } catch {}
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { pruneOnce() }, 30_000)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'context-offload: prune')

  if (!enabled) {
    ctx.logger?.info?.('[context-offload] 已通过 DSH_OFFLOAD_ENABLED=0 禁用')
    return
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    // 先让其它策略走完，再决定是否瘦身（挂在瀑布末端更稳妥）。
    const base = await next()
    const decision = base ?? { kind: 'accept' }

    // block 决策交给上游；失败结果保留原样，报错尾部往往就是关键信息。
    if (decision.kind === 'block') return decision
    if (result?.isError) return decision

    // 宿主禁止同时替换 value 与 content（会抛 TypeError）。
    // 下游已用 value 重建结果时让位：它的渲染结果才是权威。
    if (Object.hasOwn(decision, 'value')) return decision

    const content = decision.content ?? result?.content
    const text = textOf(content)
    if (!text) return decision
    if (text.includes(ANCHOR_MARK)) return decision
    if (text.length <= maxChars) return decision

    // 绝不压缩本插件自己落盘的快照：否则会产出「快照的快照」，
    // 每一跳都截断头部，模型的回读能力被逐层剥夺。
    if (targetInsideRoot(exec?.arguments, root)) return decision

    const at = Date.now()
    const toolName = safeSlug(exec?.name)
    const callId = safeSlug(exec?.callId)
    const file = path.join(root, `${stamp(at)}-${toolName}-${callId}.log`)

    const parsed = parseReadResult(text)
    let replacement

    if (parsed) {
      const head = pickHead(parsed.numbered, headBudget, maxLineChars)
      const tail = pickTail(parsed.numbered, tailBudget, maxLineChars)
      if (head.length + tail.length < parsed.numbered.length) {
        replacement = buildReadReplacement({ parsed, snapshot: file, head, tail, chars: text.length })
      }
    }
    if (!replacement) {
      const lines = text.split('\n')
      const items = lines.map((t, i) => ({ n: i + 1, text: t }))
      const head = pickHead(items, headBudget, maxLineChars)
      const tail = pickTail(items, tailBudget, maxLineChars)
      if (head.length + tail.length >= items.length) return decision
      const headCount = head.length
      const tailCount = tail.length
      replacement = buildGenericReplacement({
        head, tail,
        total: items.length,
        omittedFrom: headCount + 1,
        omittedTo: items.length - tailCount,
        omitted: items.length - headCount - tailCount,
        file, chars: text.length, headCount, tailCount,
      })
    }

    // 安全阀：包装文字本身有成本。压缩后没有明显变小就原样放行。
    if (!replacement || replacement.length > maxChars || replacement.length > text.length * 0.9) {
      return decision
    }

    try {
      await ensureRoot()
      await fsp.writeFile(file, text, 'utf8')
      await appendIndex({
        file,
        tool: String(exec?.name ?? 'unknown'),
        lines: parsed ? parsed.numbered.length : text.split('\n').length,
        bytes: text.length,
        at: new Date(at).toISOString(),
        target: parsed ? parsed.sourcePath : readableTarget(exec?.arguments),
      })
    } catch (error) {
      // 落盘失败绝不能污染工具结果：原样放行，宁可占上下文也不能丢信息。
      ctx.logger?.warn?.(`[context-offload] 落盘失败，结果原样放行: ${String(error)}`)
      return decision
    }

    return { ...decision, kind: 'accept', content: [{ type: 'text', text: replacement }] }
  }, { global: true })
}

/** 从参数里提炼人能看懂的目标，只用于索引，不参与模型内容。 */
function readableTarget(args) {
  if (!args || typeof args !== 'object') return '-'
  const pick = ['file_path', 'path', 'pattern', 'command', 'url', 'query']
  for (const key of pick) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) {
      return value.length > 160 ? `${value.slice(0, 160)}…` : value
    }
  }
  return '-'
}
