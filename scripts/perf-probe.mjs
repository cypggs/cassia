/**
 * 速度与延迟探针：同一观测点、同一方法，对任意 Cassia 部署做可重复测量。
 *
 *   BASE_URL=https://cassia.cypggs.com node scripts/perf-probe.mjs [--runs 3] [--no-msg] [--cleanup]
 *
 * 测五项（issue CAS-288 口径）：
 *   1. 首页 TTFB + TLS 握手 + TCP 建连（curl 计时分解，逐次原始值）
 *   2. Socket.IO 握手（HTTP polling 请求耗时）
 *   3. send_message → 首条 assistant 回复的首 token 延迟（真实消息，真模型）
 *   4. sandbox 内一条命令的往返（console PTY：发 printf 分段标记 → 收到执行结果）
 *   额外记录：sandbox 就绪耗时（冷/热启动参考）
 *
 * 输出：每次运行一行 JSON（timings.* 单位毫秒），最后打中位数汇总表。
 * 退出码 0 = 全部成功。并发跑到多台机上对比时，保证脚本版本一致。
 */
import { io } from 'socket.io-client'
import { execFileSync } from 'node:child_process'

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '')
const RUNS = Math.max(1, Number(process.argv[process.argv.indexOf('--runs') + 1]) || 3)
const SKIP_MSG = process.argv.includes('--no-msg')
const results = []

function median(nums) {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** 第 1 项：curl 计时分解（同一观测点的网络层） */
function curlTimings() {
  const out = execFileSync('curl', [
    '-sS', '-o', '/dev/null', '-w',
    'dns=%{time_namelookup} connect=%{time_connect} tls=%{time_appconnect} ttfb=%{time_starttransfer} total=%{time_total} code=%{http_code}',
    BASE + '/',
  ], { encoding: 'utf8' })
  const m = Object.fromEntries(out.trim().split(' ').map((kv) => kv.split('=')))
  return {
    http_code: Number(m.code),
    dns_ms: +(Number(m.dns) * 1000).toFixed(1),
    tcp_connect_ms: +((Number(m.connect) - Number(m.dns)) * 1000).toFixed(1),
    tls_handshake_ms: +((Number(m.tls) - Number(m.connect)) * 1000).toFixed(1),
    ttfb_ms: +((Number(m.ttfb) - Number(m.tls)) * 1000).toFixed(1),
    total_ms: +(Number(m.total) * 1000).toFixed(1),
  }
}

/** 第 2 项：Socket.IO HTTP 握手耗时 */
async function socketHandshakeMs() {
  const t0 = performance.now()
  const res = await fetch(`${BASE}/socket.io/?EIO=4&transport=polling`)
  await res.text()
  return +(performance.now() - t0).toFixed(1)
}

/** 第 3/4 项：真实消息首 token + console 往返 */
function socketProbe() {
  return new Promise((resolve, reject) => {
    const t0 = performance.now()
    const el = () => +(performance.now() - t0).toFixed(1)
    const s = io(BASE, { transports: ['websocket'], timeout: 20_000 })
    const timings = {}
    let sessionId, marker, markerSentAt
    const consoleBuf = []

    const fail = (where, detail) => {
      s.close()
      reject(new Error(`${where}: ${detail}`))
    }

    s.on('connect', () => {
      timings.ws_connect_ms = el()
      s.emit('create_session', {}, (sess) => {
        if (!sess?.id) return fail('create_session', JSON.stringify(sess))
        sessionId = sess.id
        timings.session_created_ms = el()
        s.emit('join_session', { sessionId }, () => {
          timings.joined_ms = el()
          marker = `PX${Math.random().toString(36).slice(2, 10)}`
          s.emit('console_start', { sessionId, cols: 120, rows: 30 }, (ack) => {
            timings.console_started_ms = el()
            if (!ack?.ok) return fail('console_start', JSON.stringify(ack))
            setTimeout(() => {
              markerSentAt = performance.now()
              s.emit('console_input', { sessionId, data: `printf '%s%s\\n' PX ${marker.slice(2)}\r` })
            }, 400)
          })
          if (!SKIP_MSG) {
            s.emit('send_message', { sessionId, text: '只回复两个字：好的' })
            timings.message_sent_ms = el()
          } else {
            finishWhenConsoleDone()
          }
        })
      })
    })

    /** agent 事件统一走 event 信封 */
    s.on('event', ({ event: e }) => {
      if (!e || typeof e !== 'object') return
      if (e.type === 'sandboxUpdate' && e.sandboxId && timings.sandbox_ready_ms === undefined) {
        timings.sandbox_ready_ms = el()
      }
      if (e.type === 'statusUpdate' && e.agentStatus === 'running' && timings.agent_running_ms === undefined) {
        timings.agent_running_ms = el()
      }
      if (timings.message_sent_ms !== undefined && e.type === 'chat' && e.content && e.sender === 'assistant' && timings.first_token_ms === undefined) {
        timings.first_token_ms = +(el() - timings.message_sent_ms).toFixed(1)
        finishWhenConsoleDone()
      }
    })
    s.on('console_data', ({ data }) => {
      consoleBuf.push(data)
      if (marker && timings.console_rtt_ms === undefined) {
        const buf = consoleBuf.join('')
        if (buf.includes(marker)) {
          timings.console_rtt_ms = +(performance.now() - markerSentAt).toFixed(1)
          finishWhenConsoleDone()
        }
      }
    })
    s.on('chat', (e) => void e)
    s.on('statusUpdate', (e) => void e)
    s.on('sandboxUpdate', (e) => void e)
    s.on('connect_error', (e) => fail('connect', e.message))

    let finished = false
    function finishWhenConsoleDone() {
      if (finished) return
      const consoleDone = timings.console_rtt_ms !== undefined
      const msgDone = SKIP_MSG || timings.first_token_ms !== undefined
      if (consoleDone && msgDone) finish()
    }
    function finish() {
      if (finished) return
      finished = true
      s.emit('console_close', { sessionId })
      setTimeout(async () => {
        if (process.argv.includes('--cleanup')) {
          await s.timeout(3000).emitWithAck('delete_session', { sessionId }).catch(() => {})
        }
        s.close()
        resolve(timings)
      }, 300)
    }
    setTimeout(() => {
      if (finished) return
      finished = true
      s.close()
      resolve({ ...timings, incomplete: true })
    }, 180_000).unref()
  })
}

for (let i = 1; i <= RUNS; i++) {
  const t0 = Date.now()
  try {
    const curl = curlTimings()
    const socketHandshake = await socketHandshakeMs()
    const sock = await socketProbe()
    const row = { run: i, at: new Date().toISOString(), ...curl, socket_handshake_ms: socketHandshake, ...sock }
    results.push(row)
    console.log(JSON.stringify(row))
  } catch (e) {
    console.log(JSON.stringify({ run: i, at: new Date().toISOString(), error: String(e.message ?? e) }))
  }
  console.error(`run ${i}/${RUNS} done in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
}

console.log('\n──────── 中位数汇总 ────────')
const keys = ['dns_ms', 'tcp_connect_ms', 'tls_handshake_ms', 'ttfb_ms', 'total_ms',
  'socket_handshake_ms', 'ws_connect_ms', 'sandbox_ready_ms', 'agent_running_ms',
  'console_started_ms', 'first_token_ms', 'console_rtt_ms']
const summary = { base: BASE, runs: results.length }
for (const k of keys) {
  const m = median(results.map((r) => r[k]).filter((v) => v !== undefined))
  if (m !== null) summary[k] = +m.toFixed(1)
}
console.log(JSON.stringify(summary, null, 2))

if (results.length !== RUNS || results.some((r) => r.incomplete || r.http_code !== 200)) process.exitCode = 1
