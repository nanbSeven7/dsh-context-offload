/**
 * v0.2 自测：直接驱动 apply() 注册的监听器。
 * 覆盖：通用文本截断 / read 结构识别 / 未超阈值 / 失败结果 / 幂等 / 索引。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = path.join(os.tmpdir(), `dsh-offload-test-${Date.now()}`)
process.env.DSH_OFFLOAD_DIR = tmpRoot
process.env.DSH_OFFLOAD_MAX_CHARS = '4000'

const mod = await import('../lib/index.js')

const listeners = []
const ctx = {
  tools: {},
  logger: { warn: () => {}, info: () => {} },
  on: (event, fn) => { if (event === 'tools/post-execute') listeners.push(fn) },
  effect: () => {},
  inject: () => {},
}
mod.apply(ctx)
if (listeners.length !== 1) throw new Error(`expected 1 listener, got ${listeners.length}`)
const listener = listeners[0]
const next = async () => ({ kind: 'accept' })
const makeExec = (name = 'read', callId = 'call_1', args = { file_path: 'C:/tmp/app.log' }) =>
  ({ name, callId, arguments: args, agent: {} })
const makeResult = (text) => ({ isError: false, content: [{ type: 'text', text }] })

let failures = 0
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${label}`); if (!cond) failures++ }

// ---- 1. 通用长文本：截断、落盘无损、行号对齐 ----
const bigLines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ERROR db pool exhausted at db.py:88`)
const big = bigLines.join('\n')
const d1 = await listener(makeExec(), makeResult(big), next)
const out1 = d1.content.map((b) => b.text).join('')
check('case1 被替换', out1.length < big.length)
const anchor = /回读锚点：(.+)/.exec(out1)?.[1]?.trim()
check('case1 有锚点', Boolean(anchor))
const onDisk = await fsp.readFile(anchor, 'utf8')
check('case1 落盘无损', onDisk === big)
const tailHeader = /--- 后 \d+ 行（从第 (\d+) 行起）---/.exec(out1)
const tailStart = Number(tailHeader?.[1])
check('case1 尾部起始行号对齐', onDisk.split('\n')[tailStart - 1] === bigLines[tailStart - 1])
check('case1 结果不超过阈值', out1.length <= 4000)

// ---- 2. read 工具的结构化输出 ----
const readShape = [
  '<path>C:\\x\\app.log</path>',
  '<type>file</type>',
  '<content>',
  ...bigLines.slice(0, 400).map((t, i) => `${i + 1}: ${t}`),
  '',
  '(Output capped. Showing lines 1-400. Use offset=401 to continue.)',
  '</content>',
].join('\n')
const d2 = await listener(makeExec('read', 'call_2'), makeResult(readShape), next)
const out2 = d2.content.map((b) => b.text).join('')
check('case2 read 结构被识别', out2.includes('read 这一页已压缩'))
check('case2 保留续读页脚', out2.includes('Use offset=401 to continue.'))
check('case2 行号是文件真实行号', /^--- 第 1-\d+ 行 ---$/m.test(out2) && /^1: line 1 /m.test(out2))
check('case2 说明不是整个文件', out2.includes('不是整个文件'))
check('case2 结果不超过阈值', out2.length <= 4000)

// ---- 3. 未超阈值：原样放行 ----
const small = 'ok, 3 lines\nsecond\nthird'
const d3 = await listener(makeExec(), makeResult(small), next)
check('case3 小结果放行', d3.content === undefined)

// ---- 4. 失败结果：原样放行 ----
const d4 = await listener(makeExec(), { isError: true, content: [{ type: 'text', text: big }] }, next)
check('case4 失败结果放行', d4.content === undefined)

// ---- 5. 幂等 ----
const d5 = await listener(makeExec(), makeResult(out1), next)
check('case5 已含锚点不二次处理', d5.content === undefined)

// ---- 5b. 读取自己的落盘快照：不得再压缩（防「快照的快照」）----
const snapshotPath = /页快照：(.+)/.exec(out2)?.[1]?.trim() ?? /回读锚点：(.+)/.exec(out1)?.[1]?.trim()
check('case5b 快照路径存在', Boolean(snapshotPath))
const snapRead = [
  `<path>${snapshotPath}</path>`,
  '<type>file</type>',
  '<content>',
  ...Array.from({ length: 400 }, (_, i) => `${i + 1}: ${'z'.repeat(150)}`),
  '',
  '(Output capped. Showing lines 1-400. Use offset=401 to continue.)',
  '</content>',
].join('\n')
const d5b = await listener(makeExec('read', 'call_snap', { file_path: snapshotPath }), makeResult(snapRead), next)
check('case5b 读自己的快照不二次压缩', d5b.content === undefined)

// 对照：同一个内容但目标是普通文件，应被压缩
const d5c = await listener(makeExec('read', 'call_other', { file_path: 'C:/tmp/app.log' }), makeResult(snapRead), next)
check('case5c 普通文件仍然压缩', d5c.content !== undefined)

// ---- 6. 下游用 value 替换时让位 ----
const d6 = await listener(makeExec(), makeResult(big), async () => ({ kind: 'accept', value: { foo: 1 } }))
check('case6 下游有 value 时让位', d6.content === undefined)

// ---- 7. 索引 ----
await new Promise((r) => setTimeout(r, 300))
const index = await fsp.readFile(path.join(tmpRoot, 'index.md'), 'utf8')
check('case7 索引有记录', index.split('\n').filter((l) => l.startsWith('- ')).length >= 2)

await fsp.rm(tmpRoot, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
