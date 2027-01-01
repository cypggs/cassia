// Pass this function to page.evaluate on an isolated, rendered HTML artifact.
// Read-only diagnostics, never a quality score. No text, URLs, or IDs leave the page.
export function inspectDelivery(kind) {
  if (!['site', 'slides'].includes(kind)) throw new Error('Expected site or slides')
  const issues = []
  const all = (selector) => [...document.querySelectorAll(selector)]
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.height > 0 && r.width > 0 && getComputedStyle(el).visibility === 'visible'
  }
  if (all('meta[content]').some(m => /<(?:title|style|script)\b/i.test(m.content)))
    issues.push('markup-in-metadata')
  const main = document.querySelector('main')
  if (main && !main.innerText.trim() && ![...main.querySelectorAll('input,textarea,img,svg,canvas,video')].some(visible))
    issues.push('empty-main')
  if (document.documentElement.scrollWidth > innerWidth + 1) issues.push('wide-page')
  if (document.querySelector('canvas') && !document.scripts.length && !document.querySelector('[onclick],[onload]'))
    issues.push('canvas-without-script')
  // A nested scroll container can clip a column even if the document fits.
  if (kind === 'site') {
    const clipped = all('table').filter(visible).some(table => {
      const box = table.getBoundingClientRect()
      for (let el = table.parentElement; el && el !== document.body; el = el.parentElement) {
        if (!['auto','scroll','hidden','clip'].includes(getComputedStyle(el).overflowX)) continue
        const bounds = el.getBoundingClientRect()
        if (box.left < bounds.left - 1 || box.right > bounds.right + 1) return true
      }
      return false
    })
    if (clipped) issues.push('table-horizontal-overflow')
    return { issues }
  }

  // For single-slide presentation mode. A continuous document is a different target.
  const slides = all('.slide,section.s,[aria-roledescription="slide"]')
  const active = slides.filter(el => {
    const r = el.getBoundingClientRect()
    return visible(el) && r.right > 0 && r.bottom > 0 && r.left < innerWidth &&
      r.top < innerHeight && getComputedStyle(el).opacity !== '0'
  })
  if (!slides.length) issues.push('unknown-slide-structure')
  else if (active.length !== 1) issues.push('visible-slide-count')
  if (active.some(el => el.hidden)) issues.push('hidden-slide-visible')
  // HTML tags inside SVG text can cause the parser to end the SVG prematurely.
  if (all('text,tspan').some(el => el.namespaceURI === 'http://www.w3.org/1999/xhtml' && active.some(s => s.contains(el))))
    issues.push('detached-svg-text')

  if (active.length === 1) {
    const slide = active[0], box = slide.getBoundingClientRect()
    const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT)
    const range = new Range()
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.textContent.trim() || t.parentElement.closest('svg,style,script,[hidden]')) continue
      range.selectNodeContents(t)
      const r = range.getBoundingClientRect()
      if (!r.width || !r.height) continue
      if (r.left < box.left - 2 || r.top < box.top - 2 || r.right > box.right + 2 || r.bottom > box.bottom + 2) {
        issues.push('text-outside-slide')
        break
      }
    }
  }
  return { slides: slides.length, visible: active.length, issues }
}
