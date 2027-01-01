export function renderSheet(doc: XMLDocument, strings: string[], table: HTMLTableElement): boolean {
  const MAX_CELLS = 20000
  const MAX_ROWS = 5000
  const MAX_COLS = 128
  const MAX_TEXT = 32767
  const MAX_MERGES = 2000

  const ownerDoc = table.ownerDocument
  let truncated = false
  let stopAll = false
  let cellCount = 0

  // This function is embedded in the sandbox frame. Keep helpers self-contained.
  function tagOf(el: Element) {
    return el.localName.toLowerCase()
  }
  function findAll(root: Element | Document, tag: string) {
    return Array.from(root.getElementsByTagNameNS('*', tag))
  }
  function directChildren(el: Element, tag: string) {
    return Array.from(el.children).filter((child) => child.localName === tag)
  }
  function firstDirect(el: Element, tag: string) {
    return Array.from(el.children).find((child) => child.localName === tag)
  }
  function attr(el: Element, name: string) {
    return el.getAttribute(name)
  }

  function colFromLetters(letters: string): number {
    let n = 0
    const s = letters.toUpperCase()
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i) - 64
      if (code < 1 || code > 26) return 0
      n = n * 26 + code
      if (n > 1000000) return n
    }
    return n
  }

  function refPos(ref: string): { r: number; c: number } | null {
    const m = /^\$?([A-Za-z]{1,8})\$?(\d{1,10})$/.exec(ref)
    if (!m) return null
    const c = colFromLetters(m[1])
    const r = parseInt(m[2], 10)
    if (!r || r < 1 || !isFinite(r) || !c) return null
    return { r: r, c: c }
  }

  function cellText(cEl: any): string {
    if (!cEl) return ''
    const t = attr(cEl, 't') || ''
    let out = ''
    if (t === 'inlineStr') {
      const isEl = firstDirect(cEl, 'is')
      const ts = findAll(isEl || cEl, 't')
      let s = ''
      for (let i = 0; i < ts.length; i++) {
        const txt = ts[i].textContent
        if (txt) s += String(txt)
        if (s.length >= MAX_TEXT) break
      }
      out = s
    } else {
      const vEl = firstDirect(cEl, 'v') || findAll(cEl, 'v')[0]
      const v = vEl && vEl.textContent != null ? String(vEl.textContent) : ''
      if (t === 's') {
        const idx = Number(v)
        if (strings && isFinite(idx) && idx >= 0 && Math.floor(idx) === idx && idx < strings.length) {
          const item = strings[idx]
          out = item == null ? '' : String(item)
        } else {
          out = ''
        }
      } else if (t === 'b') {
        const bv = v.replace(/^\s+|\s+$/g, '').toLowerCase()
        out = bv === '' ? '' : bv === '1' || bv === 'true' ? 'TRUE' : 'FALSE'
      } else {
        out = v
      }
    }
    return out.length > MAX_TEXT ? out.slice(0, MAX_TEXT) : out
  }

  // 1. Column widths from <cols><col min max width/>
  const widths: number[] = new Array(MAX_COLS + 1)
  for (let c = 0; c <= MAX_COLS; c++) widths[c] = 0
  const colsRoots = findAll(doc, 'cols')
  for (let r = 0; r < colsRoots.length; r++) {
    const colEls = directChildren(colsRoots[r], 'col')
    const list = colEls.length ? colEls : findAll(colsRoots[r], 'col')
    for (let i = 0; i < list.length && i < 1000; i++) {
      const wAttr = attr(list[i], 'width')
      if (wAttr === null) continue
      const w = parseFloat(wAttr)
      if (!(w > 0) || !isFinite(w)) continue
      let lo = parseInt(attr(list[i], 'min') || '1', 10)
      let hi = parseInt(attr(list[i], 'max') || String(lo), 10)
      if (!isFinite(lo) || lo < 1) lo = 1
      if (!isFinite(hi) || hi < lo) hi = lo
      const start = Math.max(1, lo)
      const end = Math.min(MAX_COLS, hi)
      const px = Math.max(24, Math.min(600, Math.round(w * 7 + 5)))
      for (let c = start; c <= end; c++) widths[c] = px
    }
  }

  // 2. Locate sheetData rows (direct children when possible) within row limits
  let rowsParent: any = null
  const sheetDatas = findAll(doc, 'sheetData')
  if (sheetDatas.length) rowsParent = sheetDatas[0]
  const emittedFlag = new Uint8Array(MAX_ROWS + 2)
  const rowElByNum: any[] = new Array(MAX_ROWS + 2)
  let prevRn = 0
  const considerRow = (rowEl: any): boolean => {
    const rAttr = attr(rowEl, 'r')
    let rn = rAttr !== null && rAttr !== '' ? parseInt(rAttr, 10) : prevRn + 1
    if (!isFinite(rn) || rn < 1) rn = prevRn + 1
    prevRn = rn > MAX_ROWS ? MAX_ROWS + 1 : rn
    if (rn > MAX_ROWS) {
      truncated = true
      return false
    }
    if (!emittedFlag[rn]) {
      emittedFlag[rn] = 1
      rowElByNum[rn] = rowEl
    }
    return true
  }

  if (rowsParent && rowsParent.childNodes) {
    const kids = rowsParent.childNodes
    for (let i = 0; i < kids.length; i++) {
      const node = kids[i]
      if (!node || node.nodeType !== 1 || tagOf(node) !== 'row') continue
      if (!considerRow(node)) break
    }
  } else {
    const rowEls = findAll(rowsParent || doc, 'row')
    for (let i = 0; i < rowEls.length; i++) {
      if (!considerRow(rowEls[i])) break
    }
  }

  // 3. Parse merged cells, bounded and clamped to the rendered window
  interface Merge {
    r1: number
    c1: number
    r2: number
    ec: number
    er: number
  }
  const mergeEls = findAll(doc, 'mergeCell')
  const merges: Merge[] = []
  const mergeLimitHit = mergeEls.length > 10000
  const scanMerges = Math.min(mergeEls.length, 10000)
  for (let i = 0; i < scanMerges; i++) {
    const ref = attr(mergeEls[i], 'ref')
    if (!ref) continue
    const parts = ref.replace(/\s+/g, '').split(':')
    const p1 = refPos(parts[0] || '')
    if (!p1) continue
    const p2 = parts.length > 1 ? refPos(parts[1] || '') : p1
    if (!p2) continue
    const r1 = Math.min(p1.r, p2.r)
    const r2 = Math.max(p1.r, p2.r)
    const c1 = Math.min(p1.c, p2.c)
    const c2 = Math.max(p1.c, p2.c)
    if (r1 === r2 && c1 === c2) continue
    if (r1 > MAX_ROWS || c1 > MAX_COLS || r2 < 1 || c2 < 1) continue
    if (merges.length >= MAX_MERGES) {
      truncated = true
      break
    }
    const cr1 = Math.max(1, r1)
    const cc1 = Math.max(1, c1)
    const cer = Math.min(MAX_ROWS, r2)
    const cec = Math.min(MAX_COLS, c2)
    emittedFlag[cr1] = 1
    merges.push({ r1: cr1, c1: cc1, r2: cer, ec: cec, er: cer })
  }
  if (mergeLimitHit) truncated = true

  // Logical row ordinals (1-based <tr> index among emitted rows)
  const rowOrd = new Int32Array(MAX_ROWS + 2)
  let rowOrdCount = 0
  let headerRow = 0
  for (let r = 1; r <= MAX_ROWS; r++) {
    if (emittedFlag[r]) {
      if (!headerRow) headerRow = r
      rowOrdCount++
    }
    rowOrd[r] = rowOrdCount
  }

  // Bucket merge anchors and rowSpan activate/deactivate events
  const anchorsByRow: (Merge[] | undefined)[] = new Array(MAX_ROWS + 2)
  const actAt: (Merge[] | undefined)[] = new Array(MAX_ROWS + 2)
  const deactAt: (Merge[] | undefined)[] = new Array(MAX_ROWS + 2)
  const seenAnchor: { [key: string]: boolean } = Object.create(null)

  for (let i = 0; i < merges.length; i++) {
    const m = merges[i]
    const key = m.r1 * 1000 + m.c1
    if (seenAnchor[key]) continue
    seenAnchor[key] = true
    if (!anchorsByRow[m.r1]) anchorsByRow[m.r1] = []
    anchorsByRow[m.r1]!.push(m)
    // Merges starting on the single <thead> row must not span into <tbody>
    const effEr = m.r1 === headerRow ? m.r1 : m.er
    m.er = effEr
    if (effEr > m.r1) {
      const a = m.r1 + 1
      const d = effEr + 1
      if (!actAt[a]) actAt[a] = []
      actAt[a]!.push(m)
      if (!deactAt[d]) deactAt[d] = []
      deactAt[d]!.push(m)
    }
  }

  // 4. Build table DOM with pure DOM + textContent
  while (table.firstChild) table.removeChild(table.firstChild)

  const colgroup = ownerDoc.createElement('colgroup')
  for (let c = 1; c <= MAX_COLS; c++) {
    const colEl = ownerDoc.createElement('col')
    if (widths[c] > 0) {
      colEl.style.width = widths[c] + 'px'
      colEl.setAttribute('width', String(widths[c]))
    }
    colgroup.appendChild(colEl)
  }
  const thead = ownerDoc.createElement('thead')
  const tbody = ownerDoc.createElement('tbody')
  table.appendChild(colgroup)
  table.appendChild(thead)
  table.appendChild(tbody)

  const spanAbove = new Int32Array(MAX_COLS + 1)
  const occupied = new Int32Array(MAX_COLS + 1)
  const cellFlag = new Int32Array(MAX_COLS + 1)
  const texts: string[] = new Array(MAX_COLS + 1)
  let headerDone = false

  interface Task {
    col: number
    cs: number
    rs: number
    text: string
    anchor: number
  }

  for (let r = 1; r <= MAX_ROWS; r++) {
    const da = deactAt[r]
    if (da) {
      for (let i = 0; i < da.length; i++) {
        const m = da[i]
        for (let c = m.c1; c <= m.ec; c++) spanAbove[c]--
      }
    }
    const aa = actAt[r]
    if (aa) {
      for (let i = 0; i < aa.length; i++) {
        const m = aa[i]
        for (let c = m.c1; c <= m.ec; c++) spanAbove[c]++
      }
    }

    if (!emittedFlag[r]) continue
    if (stopAll) break

    const isHeader = !headerDone
    headerDone = true
    const parent = isHeader ? thead : tbody
    const cellTag = isHeader ? 'th' : 'td'
    const tr = ownerDoc.createElement('tr')
    parent.appendChild(tr)

    cellFlag.fill(0)
    const cellCols: number[] = []
    const rowEl = rowElByNum[r]
    if (rowEl && rowEl.childNodes) {
      const kids = rowEl.childNodes
      let lastCol = 0
      for (let i = 0; i < kids.length; i++) {
        const cEl = kids[i]
        if (!cEl || cEl.nodeType !== 1 || tagOf(cEl) !== 'c') continue
        const cAttr = attr(cEl, 'r')
        let col = 0
        if (cAttr) {
          const mRef = /^\$?([A-Za-z]{1,8})/.exec(cAttr)
          if (mRef) col = colFromLetters(mRef[1])
        }
        if (col < 1) col = lastCol + 1
        lastCol = col
        if (col > MAX_COLS) {
          truncated = true
          break
        }
        if (cellFlag[col]) continue
        cellFlag[col] = 1
        texts[col] = cellText(cEl)
        cellCols.push(col)
      }
    }

    const tasks: Task[] = []
    const am = anchorsByRow[r]
    if (am) {
      for (let i = 0; i < am.length; i++) {
        const m = am[i]
        if (m.c1 < 1 || m.c1 > MAX_COLS) continue
        const rs = rowOrd[m.er] - rowOrd[r] + 1
        tasks.push({
          col: m.c1,
          cs: m.ec - m.c1 + 1,
          rs: rs > 0 ? rs : 1,
          text: texts[m.c1] || '',
          anchor: 1,
        })
      }
    }
    for (let i = 0; i < cellCols.length; i++) {
      const c = cellCols[i]
      tasks.push({ col: c, cs: 1, rs: 1, text: texts[c] || '', anchor: 0 })
    }
    tasks.sort((a, b) => (a.col !== b.col ? a.col - b.col : b.anchor - a.anchor))

    occupied.fill(0)
    let cur = 1
    for (let t = 0; t < tasks.length; t++) {
      const task = tasks[t]
      const col = task.col
      if (col < 1 || col > MAX_COLS) continue
      if (spanAbove[col] || occupied[col]) continue

      while (cur < col && (occupied[cur] || spanAbove[cur])) cur++
      while (cur < col) {
        if (cellCount >= MAX_CELLS) {
          truncated = true
          stopAll = true
          break
        }
        let end = cur
        while (end < col && !occupied[end] && !spanAbove[end]) end++
        const filler = ownerDoc.createElement(cellTag)
        const span = end - cur
        if (span > 1) {
          filler.colSpan = span
          filler.setAttribute('colspan', String(span))
        }
        filler.textContent = ''
        tr.appendChild(filler)
        cellCount++
        for (let k = cur; k < end; k++) occupied[k] = 1
        cur = end
        while (cur < col && (occupied[cur] || spanAbove[cur])) cur++
      }
      if (stopAll) break
      if (spanAbove[col] || occupied[col]) continue
      if (cellCount >= MAX_CELLS) {
        truncated = true
        stopAll = true
        break
      }

      let effCs = 1
      const wantCs = task.cs > 1 ? task.cs : 1
      while (effCs < wantCs && col + effCs <= MAX_COLS && !occupied[col + effCs] && !spanAbove[col + effCs]) {
        effCs++
      }

      const cell = ownerDoc.createElement(cellTag)
      cell.textContent = task.text
      if (effCs > 1) {
        cell.colSpan = effCs
        cell.setAttribute('colspan', String(effCs))
      }
      if (task.rs > 1) {
        cell.rowSpan = task.rs
        cell.setAttribute('rowspan', String(task.rs))
      }
      tr.appendChild(cell)
      cellCount++
      for (let k = col; k < col + effCs; k++) occupied[k] = 1
    }
  }

  return truncated
}
