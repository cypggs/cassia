// Manual staging-only benchmark. Run on each image, redirect stdout to separate JSONL files.
// Check cited pages and tool evidence independently before claiming a quality improvement.
import { TASKS, verifyCitation } from './citation.mjs'
import { readFile } from 'node:fs/promises'
import { io } from 'socket.io-client'
import { setTimeout as wait } from 'node:timers/promises'

const tasks = {
  tomllib: ["请联网搜索 Python tomllib 首次引入版本，引用 Python 官方英文文档并给出精确链接。简短回答。", "请打开刚才文档原文，核实 load 文件模式，摘录含 binary 的连续英文原文（限15词），给出该页链接和版本。不要仅依靠搜索摘要。"],
  toSorted: ["Search the web for the MDN reference for Array.prototype.toSorted. Give its direct URL and explain whether it mutates the input in one sentence.", "Read the actual page body. Quote up to 15 consecutive English words about the new array, contrast sort, and give the same MDN URL. Do not rely on search snippets."],

  zh1: "联网搜索故宫博物院北京官方网站，给出首页完整 URL 和该院所在城市。只答一行。",
  en1: "Search the web for the official Python documentation for the tomllib module. Return its full official https URL and the Python version that introduced it. One line only.",
  zh2: "请用搜索引擎搜索“2024 全国博物馆 接待观众 人次 国家文物局”，给出2024年全国博物馆接待观众总人次（亿）和一条对应报道的完整链接。只答一行。",
  en2: "Use a search engine to find the 2024 Abel Prize winner. Return the winner's name and the full URL of the official Abel Prize page for that winner. One line only.",
}
const [variant, ...selected] = process.argv.slice(2)
if (!['off', 'on'].includes(variant) || selected.some(key => !Object.hasOwn(tasks, key)))
  throw Error('Usage: node web-search.mjs off|on [zh1 en1 zh2 en2 tomllib toSorted]')
const client = io('https://cassiatest.cypggs.com', { transports: ['websocket'] })
const rpc = (event, data) => client.timeout(15000).emitWithAck(event, data)

// Capture the reference from the official site independently of the model.
// Optional pre-captured reference via CASSIA_REFS/{tomllib,toSorted}.html.
async function run(key) {
  const task = TASKS[key]
  const url = task?.officialUrl
  let body
  if (url) {
    if (process.env.CASSIA_REFS) body = await readFile(process.env.CASSIA_REFS + '/' + key + '.html','utf8')
    else {
      const r = await fetch(url, { redirect:'error', signal:AbortSignal.timeout(20000) })
      if (!r.ok) throw Error('Reference unavailable: ' + r.status)
      body = await r.text()
    }
  }
  const { id: sessionId } = await rpc('create_session', { kind: 'side', title: '搜索验收 · ' + variant + ' ' + key })
  if (!sessionId) throw Error('Session creation failed')
  if (!url) return turn(key,sessionId,tasks[key],0)
  const first = await turn(key,sessionId,tasks[key][0],0)
  const second = await turn(key,sessionId,tasks[key][1],1)
  const result = verifyCitation(key,[first.answer,second.answer].join('\n'),{[url]:body})
  return {variant,key,ms:first.ms+second.ms,turns:[first,second],
    citation:result.ok, errors:result.errors,
    nativeRead:second.web.some(s=>s.name==='web_fetch' && s.state==='ok' && s.page?.chars>0)}
}

async function turn(key,sessionId,text,previous) {
  const join = () => rpc('join_session', { sessionId })
  await join()
  client.emit('send_message', { sessionId, text })
  const start = Date.now()
  while (Date.now() - start < 600000) {
    await wait(1000)
    const { rows } = await rpc('insights', { op: 'list', session: sessionId })
    if (rows.length <= previous) continue
    const row = rows[0]
    if (!row || row.state === 'live') continue
    const { events } = await join()
    const index = events.findIndex(e => e.id === row.event)
    if (index < 0 || rows.length !== previous+1) throw Error('Ambiguous trace')
    const turn = events.slice(index + 1)
    const answer = turn.filter(e => e.type === 'chat' && e.sender === 'assistant').at(-1)?.content
    const steps = turn.filter(e => e.type === 'toolUsed' && e.status !== 'running')
      .map(e => [e.tool, e.status])
    const { model, version, state, ms, usage, calls, tools, times, errors } = row
    const { trace } = await rpc('insights',{op:'trace',id:row.id})
    const web = trace.steps.filter(s=>s.name==='web_fetch'||s.name==='web_search')
    return { web, variant, key, model, version, state, ms, usage, calls, tools, times, errors, steps, answer }
  }
  throw Error('Deadline reached. Check the staging session before retrying.')
}
try {
  for (const key of selected.length ? selected : ['zh1','en1','zh2','en2']) console.log(JSON.stringify(await run(key)))
} finally {
  client.disconnect()
}
