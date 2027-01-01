const formats: Record<string, string> = {
  html: 'html',
  htm: 'html',
  pptx: 'pptx',
  docx: 'office',
  xlsx: 'office',
  pdf: 'application/pdf',
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  jfif: 'image/jpeg',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
}
const text =
  /\.(txt|log|kts|scala|proto|gradle|mdx?|markdown|rst|csv|tsv|json[lc5]?|ndjson|ya?ml|xml|toml|ini|conf|sql|graphql|css|less|sass|scss|[cm]?[jt]sx?|vue|svelte|py|rb|sh|bash|zsh|ps1|bat|go|rs|java|kt|swift|c|cpp|h|hpp|cs|php|r|lua|pl|dart|tex|diff|patch|srt|vtt|ipynb|properties|lock|map|mmd)$/i
export function format(path: string) {
  const ext = path.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase()
  if (ext && Object.prototype.hasOwnProperty.call(formats, ext)) return formats[ext]
  if (text.test(path) || /(^|\/)(Dockerfile|Makefile|README|LICENSE)$/i.test(path)) return 'text'
}
export const limit = 12 * 1024 * 1024
export function tryPreview(path: string, size: number) {
  return (
    size <= limit &&
    !/\.(zip|tar|gz|tgz|7z|rar|bz2|xz|exe|dmg|apk|iso|doc|xls|ppt|woff2?|ttf|class|jar)$/i.test(path)
  )
}

// Decode only printable text. Never interpret unrecognised markup as HTML.
export async function plain(blob: Blob) {
  const data = new Uint8Array(await blob.arrayBuffer())
  const encoding =
    data[0] === 255 && data[1] === 254
      ? 'utf-16le'
      : data[0] === 254 && data[1] === 255
        ? 'utf-16be'
        : 'utf-8'
  const value = new TextDecoder(encoding, { fatal: true }).decode(data)
  if (/[\x00-\x08\x0e-\x1f]/.test(value)) throw Error()
  return value
}
