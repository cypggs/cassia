import { createGunzip } from 'node:zlib'
import { get } from 'node:https'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Parser, validateRemoteUrl } from './parser.mjs'

export function extract(html, anchor = '') {
  const all = [],
    main = []
  let hidden = 0,
    focus = 0
  const skip = new Set([
    'style',
    'script',
    'template',
    'noscript',
    'svg',
    'nav',
    'header',
    'footer',
    'aside',
    'form',
    'iframe',
  ])
  const separate = new Set([
    'p',
    'div',
    'br',
    'li',
    'td',
    'tr',
    'dt',
    'dd',
    'pre',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
  ])
  function append(text) {
    if (hidden) return
    all.push(text)
    if (focus) main.push(text)
  }
  let offset = -1
  const parser = new Parser({
    onopentag(name, attributes) {
      if (anchor && !hidden && offset < 0 && attributes.id === anchor) offset = all.length
      if (skip.has(name)) hidden++
      if (name === 'main' || name === 'article') focus++
      if (separate.has(name)) append('\n')
    },
    ontext: append,
    onclosetag(name) {
      if (separate.has(name)) append('\n')
      if (skip.has(name)) hidden--
      if (name === 'main' || name === 'article') focus--
    },
  })
  parser.end(html)
  return (offset >= 0 ? all.slice(offset).join('') : main.join('').trim() || all.join(''))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
}

export async function read(input, signal = AbortSignal.timeout(18000)) {
  let target = new URL(input)
  for (let i = 0; i <= 3; i++) {
    if (
      target.protocol !== 'https:' ||
      target.port ||
      target.username ||
      target.password ||
      !target.hostname.includes('.') ||
      isIP(target.hostname) ||
      target.hostname.startsWith('[')
    )
      throw Error()
    // Resolve once. The TLS socket must use the exact address checked by pi-web-access.
    let ip
    // Only on an explicitly configured fake-IP desktop, for exact public documentation hosts.
    const viaTun =
      process.env.CASSIA_SEARCH_TUN === '1' &&
      ['docs.python.org', 'developer.mozilla.org', 'nodejs.org', 'www.rfc-editor.org', 'www.gov.cn'].includes(
        target.hostname,
      )
    await validateRemoteUrl(target, {
      allowRanges: viaTun ? ['198.18.0.0/15'] : [],
      lookup: async (hostname) => {
        const records = await lookup(hostname, { all: true, family: 4 })
        ip = records[0]?.address
        return records
      },
    })
    if (!ip) throw Error()
    const request = () =>
      new Promise((resolve, reject) => {
        get(
          target,
          {
            agent: false,
            signal,
            family: 4,
            autoSelectFamily: false,
            lookup: (_, opts, cb) => cb(null, ip, 4),
            headers: { Accept: 'text/html,text/plain', 'Accept-Encoding': 'gzip', 'User-Agent': 'Cassia/1.0' },
          },
          resolve,
        ).on('error', reject)
      })
    const response = await request().catch((error) => {
      if (error.code === 'ECONNRESET' && !signal.aborted) return request()
      throw error
    })
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        target = new URL(response.headers.location, target)
        continue
      }
      const type = response.headers['content-type'] || ''
      if (
        response.statusCode !== 200 ||
        !/^text\/(html|plain)\b/i.test(type) ||
        !/^(identity|gzip)?$/.test(response.headers['content-encoding'] || '')
      )
        throw Error()
      const chunks = []
      let bytes = 0
      let stream = response
      if (response.headers['content-encoding'] === 'gzip') {
        stream = createGunzip()
        response.on('error', (error) => stream.destroy(error)).pipe(stream)
      }
      for await (const chunk of stream) {
        if ((bytes += chunk.length) > 2_000_000) throw Error()
        chunks.push(chunk)
      }
      const raw = new TextDecoder(/charset=["']?([\w-]+)/i.exec(type)?.[1] || 'utf-8').decode(
        Buffer.concat(chunks),
      )
      const text = /^text\/html/i.test(type) ? extract(raw, decodeURIComponent(target.hash.slice(1))) : raw
      if (text.length < 50) throw Error()
      return { url: target.href, text: text.slice(0, 12000), truncated: text.length > 12000 || !!target.hash }
    } finally {
      response.destroy()
    }
  }
  throw Error()
}

if (process.argv[2] === '--stdin') {
  let url = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) url += chunk
  try {
    process.stdout.write(JSON.stringify(await read(url)), () => process.exit(0))
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: e.name === 'AbortError' ? 'timeout' : 'unavailable' }))
    process.exitCode = 1
  }
}
