'use client'
import TextPreview from './TextPreview'
import { renderSheet } from './sheet'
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

async function presentation(blob: Blob, signal: AbortSignal, path: string) {
  const office = !/\.pptx$/i.test(path)
  const word = /\.docx$/i.test(path)
  const libs = await Promise.all(
    (word ? ['zip', 'word'] : office ? ['zip'] : ['zip', 'chart', 'slides']).map(async (name) => {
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
  if (word)
    return `<!doctype html>${policy}<style>
    body{margin:0;background:#e5e9ef}main{width:max-content;margin:auto}
    .docx-wrapper{padding:14px!important;background:none!important}
    .docx-wrapper>section.docx{box-shadow:0 2px 12px #1112!important;margin-bottom:14px!important}
    a{pointer-events:none}
    </style><main></main><script>${libs.join(';\n')}</script><script>
    (async()=>{
      const main=document.querySelector('main')
      const data=Uint8Array.from(atob('${encoded}'),c=>c.charCodeAt(0))
      await docx.renderAsync(data,main,null,{useBase64URL:true,renderAltChunks:false,breakPages:true,renderHeaders:true,renderFooters:true,renderFootnotes:true,renderEndnotes:true})
      let full=false
      const fit=()=>main.style.zoom=full?'1':String(Math.min(1,document.documentElement.clientWidth/Math.max(1,main.offsetWidth)))
      window.onmessage=e=>{if(e.source===parent&&typeof e.data?.full==='boolean'){full=e.data.full;fit()}}
      await document.fonts.ready
      fit()
      window.onresize=fit
      main.onclick=e=>e.preventDefault()
    })().catch(()=>parent.postMessage({failed:true},'*'))
    </script>`
  if (office)
    return `<!doctype html>${policy}<style>
    body{margin:0;color:#202632;font:13px/1.5 system-ui;display:flex;flex-direction:column;height:100vh}
    main,nav{overflow:auto}main{flex:1}nav{display:flex;flex:none;background:#eef2f8}
    button{font:inherit;padding:8px 14px;border:0;background:none;white-space:nowrap}
    button[aria-selected=true]{background:white;color:#145ecc;box-shadow:inset 0 -2px}
    td,th{padding:5px 9px;white-space:pre;max-width:480px;overflow:auto;border:solid #dde3ea;border-width:0 1px 1px 0}
    table{border-spacing:0;font-variant-numeric:tabular-nums}
    tr:nth-child(even){background:#f7f9fc}tr:hover{background:#edf5ff}
    thead th{position:sticky;top:0;background:#e4edf9;font-weight:600}
    </style><nav></nav><main></main><script>${libs[0]}</script><script>
    const renderSheet=(${renderSheet.toString()});
    (async()=>{
      const zip=await JSZip.loadAsync('${encoded}',{base64:true})
      const main=document.querySelector('main'),nav=document.querySelector('nav')
      const all=(node,tag)=>Array.from(node.getElementsByTagNameNS('*',tag))
      async function xml(name){
        const raw=await zip.file(name).async('string')
        if(raw.includes('<!DOCTYPE'))throw Error()
        const doc=new DOMParser().parseFromString(raw,'application/xml')
        if(doc.querySelector('parsererror'))throw Error()
        return doc
      }
      const strings=zip.file('xl/sharedStrings.xml')?all(await xml('xl/sharedStrings.xml'),'si').map(s=>s.textContent):[]
      const sheets=all(await xml('xl/workbook.xml'),'sheet')
      const rels=all(await xml('xl/_rels/workbook.xml.rels'),'Relationship')
      let current
      for(const sheet of sheets){
        const target=rels.find(r=>r.getAttribute('Id')===sheet.getAttribute('r:id'))?.getAttribute('Target')
        if(!target || ['hidden','veryHidden'].includes(sheet.getAttribute('state')))continue
        const button=document.createElement('button')
        button.textContent=sheet.getAttribute('name')
        nav.append(button)
        button.onclick=async()=>{
          current?.setAttribute('aria-selected','false')
          current=button
          button.setAttribute('aria-selected','true')
          main.textContent='…'
          try{
            const doc=await xml(target.startsWith('/')?target.slice(1):'xl/'+target)
            if(button!==current)return
            const table=document.createElement('table')
            const partial=renderSheet(doc,strings,table)
            main.replaceChildren(table)
            if(partial)main.prepend('… 部分数据 / Partial preview')
            main.scrollTo(0,0)
          }catch{if(button===current)parent.postMessage({failed:true},'*')}
        }
      }
      if(!nav.firstChild)throw Error()
      nav.firstChild.click()
  })().catch(()=>parent.postMessage({failed:true},'*'))
  </script>`
  return `<!doctype html>${policy}<style>body{background:#17191e;color:white;margin:0;height:100vh;display:grid;grid-template-rows:1fr;font:14px system-ui;text-align:center}main{position:relative;overflow:hidden}canvas{position:absolute;top:50%;left:50%;transform-origin:center}</style>
  <main><canvas width="1280" height="720" id="screen"></canvas></main><span hidden></span>
  <script>${libs.join(';\n')}</script><script>
  (async () => {
    const data=Uint8Array.from(atob('${encoded}'),c=>c.charCodeAt(0))
    const canvas=document.querySelector('canvas')
    const zip=await JSZip.loadAsync(data)
    const raw=await zip.file('ppt/presentation.xml').async('string')
    if(raw.includes('<!DOCTYPE'))throw Error()
    const size=new DOMParser().parseFromString(raw,'application/xml').getElementsByTagNameNS('*','sldSz')[0]
    const cx=Number(size?.getAttribute('cx')),cy=Number(size?.getAttribute('cy'))
    if(cx>0&&cy>0&&Number.isFinite(cx+cy)){
      const scale=1920/Math.max(cx,cy)/Math.max(1,devicePixelRatio)
      canvas.width=Math.max(1,Math.round(cx*scale))
      canvas.height=Math.max(1,Math.round(cy*scale))
    }
    const width=canvas.width,height=canvas.height
    canvas.style.width=width+'px'
    canvas.style.height=height+'px'
    const fit=()=>canvas.style.transform='translate(-50%,-50%) scale('+Math.min(innerWidth/width,innerHeight/height)+')'
    fit()
    window.onresize=fit
    const viewer = new PptxViewJS.PPTXViewer({autoChartRerenderDelayMs:0,canvas})
    await viewer.loadFile(new File([data],'slides.pptx'))
    await document.fonts.ready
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
  const [source, setSource] = useState(false)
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
        if (ppt || kind === 'office') return presentation(blob, signal, path)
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
        {/\.docx$/i.test(path) && doc && (
          <button
            onClick={() => {
              frame.current?.contentWindow?.postMessage({ full: !active }, '*')
              setActive(!active)
            }}
          >
            {active ? l('适合宽度', 'Fit width') : '100%'}
          </button>
        )}
        {value !== undefined && /\.(md|markdown|mdx|csv|tsv)$/i.test(path) && (
          <button onClick={() => setSource(!source)}>
            {source ? l('预览', 'Preview') : l('原文', 'Source')}
          </button>
        )}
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
      {value !== undefined ? (
        source ? (
          <pre className="artifact-text">{value}</pre>
        ) : (
          <TextPreview path={path} text={value} />
        )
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
          key={String(kind === 'html' && active)}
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
