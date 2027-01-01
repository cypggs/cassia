// Manual staging-only benchmark. Run on each image, redirect stdout to separate JSONL files.
// Check cited pages and tool evidence independently before claiming a quality improvement.
import { io } from 'socket.io-client'
import { setTimeout as wait } from 'node:timers/promises'

const tasks = {
  zh1: "联网搜索故宫博物院北京官方网站，给出首页完整 URL 和该院所在城市。只答一行。",
  en1: "Search the web for the official Python documentation for the tomllib module. Return its full official https URL and the Python version that introduced it. One line only.",
  zh2: "请用搜索引擎搜索“2024 全国博物馆 接待观众 人次 国家文物局”，给出2024年全国博物馆接待观众总人次（亿）和一条对应报道的完整链接。只答一行。",
  en2: "Use a search engine to find the 2024 Abel Prize winner. Return the winner's name and the full URL of the official Abel Prize page for that winner. One line only.",
}
const [variant, ...selected] = process.argv.slice(2)
if (!['off', 'on'].includes(variant) || selected.some(key => !Object.hasOwn(tasks, key)))
  throw Error('Usage: node web-search.mjs off|on [zh1 en1 zh2 en2]')
const client = io('https://cassiatest.cypggs.com', { transports: ['websocket'] })
const rpc = (event, data) => client.timeout(15000).emitWithAck(event, data)

async function run(key) {
  const { id: sessionId } = await rpc('create_session', { kind: 'side', title: '搜索验收 · ' + variant + ' ' + key })
  if (!sessionId) throw Error('Session creation failed')
  const join = () => rpc('join_session', { sessionId })
  await join()
  client.emit('send_message', { sessionId, text: tasks[key] })
  const start = Date.now()
  while (Date.now() - start < 600000) {
    await wait(1000)
    const { rows } = await rpc('insights', { op: 'list', session: sessionId })
    const row = rows[0]
    if (!row || row.state === 'live') continue
    const { events } = await join()
    const index = events.findIndex(e => e.id === row.event)
    if (index < 0 || rows.length !== 1) throw Error('Ambiguous trace')
    const turn = events.slice(index + 1)
    const answer = turn.filter(e => e.type === 'chat' && e.sender === 'assistant').at(-1)?.content
    const steps = turn.filter(e => e.type === 'toolUsed' && e.status !== 'running')
      .map(e => [e.tool, e.status])
    const { model, version, state, ms, usage, calls, tools, times, errors } = row
    return { variant, key, model, version, state, ms, usage, calls, tools, times, errors, steps, answer }
  }
  throw Error('Deadline reached. Check the staging session before retrying.')
}
try {
  for (const key of selected.length ? selected : Object.keys(tasks)) console.log(JSON.stringify(await run(key)))
} finally {
  client.disconnect()
}
