import { useEffect, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { parseCSV } from './csv'
import { useI18n } from '@/lib/i18n'

const languages: Record<string, string> = {
  proto: 'protobuf',
  kts: 'kotlin',
  tex: 'latex',
  tsx: 'typescript',
  jsx: 'javascript',
  mts: 'typescript',
  cts: 'typescript',
  mjs: 'javascript',
  cjs: 'javascript',
  vue: 'xml',
  svelte: 'xml',
  ipynb: 'json',
  h: 'cpp',
  hpp: 'cpp',
  zsh: 'bash',
  ps1: 'powershell',
  dockerfile: 'dockerfile',
}
function Code({ lang, text }: { lang: string; text: string }) {
  const [html, setHtml] = useState('')
  useEffect(() => {
    if (!lang || text.length > 250000 || !window.Worker) return
    const worker = new Worker('/cassia-viewer/code.js')
    const stop = () => worker.terminate()
    const timer = setTimeout(stop, 3500)
    worker.onmessage = (e) => {
      setHtml(e.data.html)
      stop()
    }
    worker.postMessage({
      text,
      lang: Object.prototype.hasOwnProperty.call(languages, lang) ? languages[lang] : lang,
    })
    return () => {
      clearTimeout(timer)
      stop()
    }
  }, [lang, text])
  // Only highlight.js output can enter this sink. The raw file always stays a text node.
  return html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>
}

export default function TextPreview({ path, text }: { path: string; text: string }) {
  const { lang } = useI18n()
  const ext = path.split('/').pop()!.split('.').pop()!.toLowerCase()
  const zh = lang === 'zh'
  if (/^(csv|tsv)$/.test(ext)) {
    const { rows, truncated } = parseCSV(text, ext === 'csv' ? ',' : '\t')
    return (
      <div className="artifact-grid">
        {truncated && <aside>{zh ? '大表格仅展示部分数据' : 'Large table · partial preview'}</aside>}
        <table>
          <thead>
            <tr>{rows[0]?.map((cell, i) => <th key={i}>{cell}</th>)}</tr>
          </thead>
          <tbody>
            {rows.slice(1).map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }
  if (/^(md|mdx|markdown|readme)$/.test(ext) && text.length <= 500000) {
    let blocks = 0
    return (
      <article className="md artifact-markdown">
        <ReactMarkdown
          skipHtml
          remarkPlugins={[remarkGfm]}
          components={{
            img: ({ alt }) => <span>{alt}</span>,
            a: ({ href, children }) =>
              /^https?:\/\//i.test(href || '') ? (
                <a target="_blank" rel="noreferrer noopener" href={href}>
                  {children}
                </a>
              ) : (
                <span>{children}</span>
              ),
            code: ({ children, className }) => {
              const language = className?.match(/^language-([\w+-]+)/)?.[1]
              return language && ++blocks <= 4 ? (
                <Code text={String(children)} lang={language} />
              ) : (
                <code>{children}</code>
              )
            },
          }}
        >
          {text}
        </ReactMarkdown>
      </article>
    )
  }
  return (
    <pre className="artifact-text">
      {/^(txt|log|license)$/.test(ext) ? text : <Code text={text} lang={ext} />}
    </pre>
  )
}
