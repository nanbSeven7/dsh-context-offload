/**
 * 失败放行自测：落盘目录不可用（指向一个已存在的文件）时，
 * 必须原样放行、不得吞掉工具结果，并且只记录一条 warn。
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const base = path.join(os.tmpdir(), `dsh-offload-fail-${Date.now()}`)
await fsp.mkdir(base, { recursive: true })
// 把落盘目录指到一个普通文件上，mkdir 必然失败。
const blocker = path.join(base, 'not-a-dir')
await fsp.writeFile(blocker, 'x', 'utf8')
process.env.DSH_OFFLOAD_DIR = blocker
// 阈值要足够大到能被替换（否则「没变小就不换」的安全阀会先拦住，走不到落盘）。
process.env.DSH_OFFLOAD_MAX_CHARS = '2000'

const mod = await import('../lib/index.js')

const listeners = []
const logs = []
mod.apply({
  tools: {},
  logger: { warn: (m) => logs.push(m), info: () => {} },
  on: (event, fn) => { if (event === 'tools/post-execute') listeners.push(fn) },
  effect: () => {},
  inject: () => {},
})

const big = Array.from({ length: 500 }, (_, i) => `line ${i + 1} payload`).join('\n')
const result = { isError: false, content: [{ type: 'text', text: big }] }
const decision = await listeners[0](
  { name: 'read', callId: 'c1', arguments: { file_path: 'C:/x.log' } },
  result,
  async () => ({ kind: 'accept' }),
)

const passThrough = decision.content === undefined
console.log('--- fail-open (result untouched):', passThrough)
console.log('--- warned once:', logs.length === 1 && /落盘失败/.test(logs[0]))

await fsp.rm(base, { recursive: true, force: true })
if (!passThrough || logs.length !== 1) {
  console.error('FAIL: 落盘失败时必须原样放行')
  process.exit(1)
}
console.log('FAILOPEN OK')
