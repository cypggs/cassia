'use client'
import { format, limit, plain } from './filePreview'
import { useEffect, useRef, useState } from 'react'
import { authHeaders, downloadSessionFile } from '@/lib/commercial/authToken'
import { SOCKET_URL } from '@/lib/useCassia'
import { useI18n } from '@/lib/i18n'

export function artifactPath(href = '') {
  try {
    const path = decodeURIComponent(
      href
        .replace(/^sandbox:/, '')
        .replace(/^\/home\/user\/(?:workspace\/[\w-]+\/)?/, '')
        .replace(/^\.\//, ''),
    )
    if (/[\\:\x00-\x1f?#]/.test(path) || path.split('/').some((x) => !x || x.startsWith('.'))) return
    if (format(path)) return path
  } catch {}
}

async function read(response: Response) {
  if (!response.ok || !response.body) throw Error()
  const reader = response.body.getReader()
  const chunks: BlobPart[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if ((total += value.byteLength) > limit) {
      await reader.cancel()
      throw Error()
    }
    chunks.push(value as BlobPart)
  }
  return new Blob(chunks)
}

const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data: blob:; media-src data: blob:; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">`

async function presentation(blob: Blob, signal: AbortSignal, office: boolean) {
  const libs = await Promise.all(
    (office ? ['zip'] : ['zip', 'chart', 'slides']).map(async (name) => {
      const r = await fetch('/cassia-viewer/' + name + '.js', { signal })
      if (!r.ok) throw Error()
      return (await r.text()).replace(/<\/script/gi, '<\\/script')
    }),
  )
  const bytes = await blob.arrayBuffer()
  const view = new DataView(bytes)
  // Check ZIP central directory limits before inflating a presentation.
  let pos = bytes.byteLength - 22
  while (pos >= 0 && pos >= bytes.byteLength - 65557 && view.getUint32(pos, true) !== 0x06054b50) pos--
  if (pos < 0 || view.getUint32(pos, true) !== 0x06054b50) throw Error()
  const count = view.getUint16(pos + 10, true)
  pos = view.getUint32(pos + 16, true)
  let expanded = 0
  if (!count || count > 3000) throw Error()
  for (let i = 0; i < count; i++) {
    if (
      view.getUint32(pos, true) !== 0x02014b50 ||
      (expanded += view.getUint32(pos + 24, true)) > 64 * 1024 * 1024
    )
      throw Error()
    pos +=
      46 + view.getUint16(pos + 28, true) + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true)
  }
  const encoded = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reject
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(blob)
  })
  // Keep decompression and XML parsing inside the same isolated frame as PPTX.
  if (office)
    return `<!doctype html>${policy}<style>
  body{font:15px/1.65 system-ui;margin:20px;color:#202632;overflow-wrap:anywhere}
  td{border:1px solid #ddd;padding:4px 9px;white-space:pre;max-width:480px;overflow:auto}
  table{border-collapse:collapse;font-size:13px}h2{font-size:16px}</style>
  <main></main><script>${libs[0]}</script><script>
  (async()=>{
    const zip=await JSZip.loadAsync('${encoded}',{base64:true})
    const main=document.querySelector('main')
    function add(parent,tag,value=''){
      const el=document.createElement(tag);el.textContent=value;parent.append(el);return el
    }
    const all=(node,tag)=>Array.from(node.getElementsByTagNameNS('*',tag))
    async function xml(name){
      const raw=await zip.file(name).async('string')
      if(raw.includes('<!DOCTYPE'))throw Error()
      const doc=new DOMParser().parseFromString(raw,'application/xml')
      if(doc.querySelector('parsererror'))throw Error()
      return doc
    }
    if(zip.file('word/document.xml')){
      const doc=await xml('word/document.xml')
      for(const p of all(doc,'p').slice(0,5000))add(main,'p',all(p,'t').map(t=>t.textContent).join(''))
    }else{
      const strings=zip.file('xl/sharedStrings.xml')?all(await xml('xl/sharedStrings.xml'),'si').map(s=>s.textContent):[]
      const sheets=all(await xml('xl/workbook.xml'),'sheet')
      const rels=all(await xml('xl/_rels/workbook.xml.rels'),'Relationship')
      let budget=20000
      for(const sheet of sheets){
        if(budget<=0)break
        const target=rels.find(r=>r.getAttribute('Id')===sheet.getAttribute('r:id'))?.getAttribute('Target')
        if(!target || ['hidden','veryHidden'].includes(sheet.getAttribute('state')))continue
        const doc=await xml(target.startsWith('/')?target.slice(1):'xl/'+target)
        add(main,'h2',sheet.getAttribute('name'))
        const table=add(main,'table')
        for(const row of all(doc,'row')){
          if(--budget<=0)break
          const tr=add(table,'tr')
          add(tr,'td',row.getAttribute('r'))
          let last=0
          for(const c of all(row,'c')){
            if(--budget<=0)break
            const col=Array.from(c.getAttribute('r')?.match(/^[A-Z]+/)?.[0]||'').reduce((n,x)=>26*n+x.charCodeAt(0)-64,0)
            if(col>last+1)add(tr,'td').colSpan=col-last-1
            last=col
            const v=all(c,'v')[0]?.textContent
            const t=c.getAttribute('t')
            add(tr,'td',t==='s'?strings[Number(v)]:t==='inlineStr'?all(c,'t').map(x=>x.textContent).join(''):v)
          }
        }
      }
    }
    if(!main.childElementCount)throw Error()
  })().catch(()=>parent.postMessage({failed:true},'*'))
  </script>`
  return `<!doctype html>${policy}<style>body{background:#17191e;color:white;margin:0;height:100vh;display:grid;grid-template-rows:1fr;font:14px system-ui;text-align:center}main{min-height:0;display:grid;place-items:center}canvas{width:100%!important;height:100%!important;min-width:0;min-height:0;object-fit:contain}button{background:#353942;color:white;border:0;border-radius:8px;padding:5px 18px;font-size:18px}span{margin:0 16px}</style>
  <main><canvas width="1280" height="720" id="screen"></canvas></main><span hidden></span>
  <script>${libs.join(';\n')}</script><script>
  (async () => {
    const viewer = new PptxViewJS.PPTXViewer({autoChartRerenderDelayMs:0,canvas:document.querySelector('canvas')})
    await viewer.loadFile(new File([Uint8Array.from(atob('${encoded}'),c=>c.charCodeAt(0))],'slides.pptx'))
    let index=0, busy=false
    const total=viewer.getSlideCount()
    async function show(n){
      if(busy||n<0||n>=total)return
      busy=true
      try{await viewer.renderSlide(n);index=n;parent.postMessage({page:n+1,total},'*')}
      catch{parent.postMessage({failed:true},'*')}
      finally{busy=false}
    }
    window.onmessage=e=>{if(e.source===parent && [1,-1].includes(e.data))show(index+e.data)}
    document.onkeydown=e=>{if(e.key==='ArrowLeft')show(index-1);if(e.key==='ArrowRight')show(index+1)}
    await show(0)
  })().catch(()=>parent.postMessage({failed:true},'*'))
  </script>`
}

export function Artifact({ sessionId, path, close }: { sessionId: string; path: string; close(): void }) {
  const { lang } = useI18n()
  const l = (zh: string, en: string) => (lang === 'zh' ? zh : en)
  const kind = format(path)
  const ppt = kind === 'pptx'
  const [value, setValue] = useState<string>()
  const [media, setMedia] = useState('')
  const dismiss = useRef(close)
  dismiss.current = close
  const frame = useRef<HTMLIFrameElement>(null)
  const [slide, setSlide] = useState({ page: 0, total: 0 })
  useEffect(() => {
    if (!ppt && kind !== 'office') return
    function update(e: MessageEvent) {
      if (!frame.current || e.source !== frame.current.contentWindow) return
      const { page, total, failed } = e.data ?? {}
      if (failed === true) setFailed(true)
      if (Number.isInteger(page) && Number.isInteger(total) && page > 0 && page <= total && total <= 3000)
        setSlide({ page, total })
    }
    window.addEventListener('message', update)
    return () => window.removeEventListener('message', update)
  }, [ppt, kind])
  const [doc, setDoc] = useState('')
  const [failed, setFailed] = useState(false)
  const original = useRef<Blob | undefined>(undefined)
  useEffect(() => {
    if (!failed || !original.current) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(original.current)
    original.current = undefined
    link.download = path.split('/').pop() || 'download'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    dismiss.current()
  }, [failed, path])
  const [active, setActive] = useState(false)
  const [digest, setDigest] = useState('')
  const [link, setLink] = useState<{ url: string; expires: string } | null>(null)
  const endpoint = SOCKET_URL + '/sessions/' + sessionId + '/file?path=' + encodeURIComponent(path)
  useEffect(() => {
    const c = new AbortController()
    const signal = c.signal
    let url = ''
    original.current = undefined
    void fetch(endpoint, { headers: authHeaders(), signal })
      .then(read)
      .then(async (blob) => {
        if (signal.aborted) return ''
        original.current = blob
        if (ppt || kind === 'office') return presentation(blob, signal, kind === 'office')
        if (kind !== 'html') {
          if (kind?.includes('/')) {
            if (
              kind === 'application/pdf' &&
              (navigator.pdfViewerEnabled === false || !(await blob.slice(0, 5).text()).startsWith('%PDF-'))
            )
              throw Error()
            if (signal.aborted) return ''
            url = URL.createObjectURL(blob.slice(0, blob.size, kind))
            setMedia(url)
          } else {
            const text = await plain(blob)
            if (!signal.aborted) setValue(text)
          }
          return ''
        }
        const html = await blob.text()
        if (blob.size <= 10_000_000 && crypto.subtle) {
          const hash = await fingerprint(blob)
          if (!signal.aborted) setDigest(hash)
        }
        return '<!doctype html>' + policy + html.replace(/^\s*<!doctype html>/i, '')
      })
      .then((text) => {
        if (!signal.aborted) setDoc(text)
      })
      .catch(() => {
        if (signal.aborted) return
        setFailed(true)
      })
    return () => {
      c.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [endpoint, ppt, kind])
  return (
    <section className="artifact">
      <header>
        <button onClick={close}>‹ {l('文件', 'Files')}</button>
        <strong title={path}>{path.split('/').pop()}</strong>
        {kind === 'html' && doc && (
          <button onClick={() => setActive(!active)}>
            {active ? l('静态', 'Static') : l('运行脚本', 'Run scripts')}
          </button>
        )}
        {digest && !link && (
          <PublishButton sessionId={sessionId} path={path} digest={digest} setLink={setLink} />
        )}
        <button onClick={() => void downloadSessionFile(sessionId, path)}>{l('下载', 'Download')}</button>
      </header>
      {link && (
        <aside>
          <a target="_blank" rel="noreferrer" href={link.url}>
            {link.url}
          </a>{' '}
          · {l('到期', 'Expires')} {new Date(link.expires).toLocaleDateString()}
        </aside>
      )}
      {kind === 'office' && (
        <aside>
          {l('内容预览 · 长文档或大表格可能截断', 'Content preview · large documents may be truncated')}
        </aside>
      )}
      {value !== undefined ? (
        <pre className="artifact-text">{value}</pre>
      ) : media && !failed ? (
        kind?.startsWith('image/') ? (
          <img className="artifact-media" alt={path} src={media} onError={() => setFailed(true)} />
        ) : kind?.startsWith('audio/') ? (
          <audio className="artifact-media" src={media} controls onError={() => setFailed(true)} />
        ) : kind?.startsWith('video/') ? (
          <video className="artifact-media" src={media} controls onError={() => setFailed(true)} />
        ) : (
          <iframe title={path} src={media} referrerPolicy="no-referrer" />
        )
      ) : doc && !failed ? (
        <iframe
          ref={frame}
          key={String(active)}
          title={path}
          referrerPolicy="no-referrer"
          sandbox={ppt || kind === 'office' || active ? 'allow-scripts' : ''}
          srcDoc={doc}
        />
      ) : (
        <p>
          {failed
            ? l('无法预览或超过 12 MB，请下载查看。', 'Unavailable or over 12 MB. Please download.')
            : '…'}
        </p>
      )}
      {ppt && doc && !failed && (
        <header style={{ justifyContent: 'center' }}>
          <button
            aria-label={l('上一页', 'Previous slide')}
            disabled={slide.page <= 1}
            onClick={() => frame.current?.contentWindow?.postMessage(-1, '*')}
          >
            ‹
          </button>
          <span>{slide.page ? slide.page + ' / ' + slide.total : '…'}</span>
          <button
            aria-label={l('下一页', 'Next slide')}
            disabled={slide.page >= slide.total}
            onClick={() => frame.current?.contentWindow?.postMessage(1, '*')}
          >
            ›
          </button>
        </header>
      )}
    </section>
  )
}

async function fingerprint(blob: Blob) {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

export function PublishButton({
  sessionId,
  path,
  digest,
  setLink: complete,
}: {
  sessionId: string
  path: string
  digest?: string
  setLink?(link: { url: string; expires: string }): void
}) {
  const { lang } = useI18n()
  const l = (zh: string, en: string) => (lang === 'zh' ? zh : en)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const chat = !digest
  const endpoint = SOCKET_URL + '/sessions/' + sessionId + '/file?path=' + encodeURIComponent(path)
  function setLink(link: { url: string; expires: string }) {
    setDone(true)
    complete?.(link)
  }
  async function publish() {
    if (
      !confirm(
        path +
          '\n' +
          l(
            '将此单个 HTML 文件公开上传到 ship.page，任何持链接者都能访问源代码。请先确认没有隐私或密钥。继续？',
            'Publish this single HTML file and its source publicly on ship.page? Check for private data and secrets first.',
          ),
      )
    )
      return
    setBusy(true)
    try {
      let hash = digest
      if (!hash) {
        const blob = await read(await fetch(endpoint, { headers: authHeaders() }))
        if (blob.size > 10_000_000) throw Error()
        hash = await fingerprint(blob)
      }
      const r = await fetch(endpoint + '&publish=' + hash + (chat ? '&chat=1' : ''), {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: '{}',
      })
      if (r.status === 429) {
        alert(l('发布过于频繁，请稍后重试。', 'Publishing is rate limited. Try again later.'))
        return
      }
      if (r.status === 409) {
        alert(l('文件已修改，请重新打开预览后再发布。', 'The file changed. Reopen it before publishing.'))
        return
      }
      if (!r.ok) throw Error()
      setLink(await r.json())
    } catch {
      alert(l('未收到发布确认，请稍后再试。', 'Publication was not confirmed. Try again later.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" disabled={busy || done} onClick={publish}>
      {busy
        ? '…'
        : done
          ? l('已发布', 'Published')
          : chat
            ? l('发布到 ship.page', 'Publish to ship.page')
            : l('公开发布', 'Publish')}
    </button>
  )
}
