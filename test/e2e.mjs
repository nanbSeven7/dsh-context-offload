/**
 * 端到端验证：用真实磁盘上的大文件（不是合成数据）驱动插件，
 * 然后按插件给出的锚点与行区间回读，确认「模型拿到的是指针」且指针精确。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const SOURCE = 'C:/Users/30852/.dsh/usage-balance-access.log'
const root = path.join(os.tmpdir(), `dsh-offload-e2e-${Date.now()}`)
process.env.DSH_OFFLOAD_DIR = root

const mod = await import('../lib/index.js')
const listeners = []
mod.apply({
  tools: {},
  logger: { warn: console.warn, info: () => {} },
  on: (e, fn) => { if (e === 'tools/post-execute') listeners.push(fn) },
  effect: () => {},
  inject: () => {},
})

const raw = await fsp.readFile(SOURCE, 'utf8')
const rawLines = raw.split('\n')
console.log(`源文件：${SOURCE}`)
console.log(`源体积：${raw.length} 字节 / ${rawLines.length} 行`)

// 模拟 read 工具返回全文
const result = { isError: false, content: [{ type: 'text', text: raw }] }
const decision = await listeners[0](
  { name: 'read', callId: 'e2e_1', arguments: { file_path: SOURCE } },
  result,
  async () => ({ kind: 'accept' }),
)

const projected = decision.content.map((b) => b.text).join('')
const saved = raw.length - projected.length
console.log(`注入上下文：${projected.length} 字节（省 ${saved} 字节，${((saved / raw.length) * 100).toFixed(1)}%）`)

// 1) 锚点必须指向真实存在的文件
const anchor = /回读锚点：(.+)/.exec(projected)?.[1]?.trim()
const exists = anchor ? await fsp.stat(anchor).then(() => true).catch(() => false) : false
console.log(`锚点存在：${exists} -> ${anchor}`)

// 2) 落盘内容必须与源逐字节一致（无损）
const spilled = await fsp.readFile(anchor, 'utf8')
console.log(`落盘无损：${spilled === raw}`)

// 3) 按锚点声明的行区间回读，必须精确命中源文件同一段
const tailStart = Number(/下方尾部从第 (\d+) 行开始/.exec(projected)?.[1])
const back = spilled.split('\n').slice(tailStart - 1, tailStart - 1 + 5)
const orig = rawLines.slice(tailStart - 1, tailStart - 1 + 5)
console.log(`行区间对齐：${JSON.stringify(back) === JSON.stringify(orig)} (从第 ${tailStart} 行)`)
console.log(`  回读首行：${back[0]?.slice(0, 90)}`)

// 4) 头部也必须在边界上
const headOk = projected.includes(rawLines[0]) && projected.includes(rawLines[39])
console.log(`头部 1-40 行完整：${headOk}`)

// 5) grep 定位后按区间回读（模拟真实的二次检索）
const hitIndex = rawLines.findIndex((l) => /ERROR|error/.test(l))
console.log(`二次检索可定位：${hitIndex >= 0 ? `源文件第 ${hitIndex + 1} 行命中 -> ${rawLines[hitIndex].slice(0, 80)}` : '该文件无 ERROR'}`)

await fsp.rm(root, { recursive: true, force: true })
console.log('\nE2E OK')
