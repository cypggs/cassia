const MAX_CELLS = 20_000
const MAX_ROWS = 5_000
const MAX_COLS = 128

export function parseCSV(text: string, delimiter: string = ','): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = []
  let truncated = false
  let cells = 0

  const len = text.length
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0
  if (i >= len) return { rows, truncated }

  const sep = delimiter || ','
  const sepLen = sep.length
  const sepCode = sep.charCodeAt(0)

  const isSep = (pos: number) =>
    sepLen === 1
      ? text.charCodeAt(pos) === sepCode
      : text.charCodeAt(pos) === sepCode && text.startsWith(sep, pos)

  const isEol = (code: number) => code === 10 || code === 13

  const consumeEol = () => {
    if (i >= len) return
    const code = text.charCodeAt(i)
    if (code === 13) {
      i += i + 1 < len && text.charCodeAt(i + 1) === 10 ? 2 : 1
    } else if (code === 10) {
      i++
    }
  }

  const readField = (): string => {
    if (i < len && text.charCodeAt(i) === 34) {
      i++
      let value = ''
      let start = i
      while (i < len) {
        if (text.charCodeAt(i) === 34) {
          if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
            value += text.slice(start, i + 1)
            i += 2
            start = i
          } else {
            value = value ? value + text.slice(start, i) : text.slice(start, i)
            i++
            const trail = i
            while (i < len && !isEol(text.charCodeAt(i)) && !isSep(i)) i++
            if (i > trail) value += text.slice(trail, i)
            return value
          }
        } else {
          i++
        }
      }
      return value ? value + text.slice(start, i) : text.slice(start, i)
    }
    const start = i
    while (i < len && !isEol(text.charCodeAt(i)) && !isSep(i)) i++
    return text.slice(start, i)
  }

  const skipRestOfRow = () => {
    for (;;) {
      if (i < len && text.charCodeAt(i) === 34) {
        i++
        while (i < len) {
          if (text.charCodeAt(i) === 34) {
            if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
              i += 2
            } else {
              i++
              break
            }
          } else {
            i++
          }
        }
      }
      while (i < len && !isEol(text.charCodeAt(i)) && !isSep(i)) i++
      if (i < len && isSep(i)) {
        i += sepLen
        continue
      }
      break
    }
  }

  while (i < len) {
    if (rows.length >= MAX_ROWS || cells >= MAX_CELLS) {
      truncated = true
      break
    }

    const row: string[] = []
    let hitCellLimit = false

    for (;;) {
      row.push(readField())
      cells++

      if (i < len && isSep(i)) {
        if (cells >= MAX_CELLS) {
          truncated = true
          hitCellLimit = true
          break
        }
        if (row.length >= MAX_COLS) {
          truncated = true
          i += sepLen
          skipRestOfRow()
          break
        }
        i += sepLen
        continue
      }
      break
    }

    rows.push(row)
    if (hitCellLimit) break
    consumeEol()
  }

  return { rows, truncated }
}
