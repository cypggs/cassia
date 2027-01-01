import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseCSV } from '../../components/csv'

function totalCells(rows: string[][]) {
  return rows.reduce((sum, row) => sum + row.length, 0)
}

describe('parseCSV', () => {
  describe('basic parsing and delimiters', () => {
    it('handles empty input', () => {
      assert.deepEqual(parseCSV('', ','), { rows: [], truncated: false })
    })

    it('parses standard comma-separated rows', () => {
      assert.deepEqual(parseCSV('name,age,city\nAlice,30,Beijing\nBob,25,Shanghai', ','), {
        rows: [
          ['name', 'age', 'city'],
          ['Alice', '30', 'Beijing'],
          ['Bob', '25', 'Shanghai'],
        ],
        truncated: false,
      })
    })

    it('parses tab-separated values (TSV) and other delimiters', () => {
      assert.deepEqual(parseCSV('a,1\tb,2\n"c\td"\te', '\t'), {
        rows: [
          ['a,1', 'b,2'],
          ['c\td', 'e'],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV('1;2;3\n4;5;6', ';'), {
        rows: [
          ['1', '2', '3'],
          ['4', '5', '6'],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV('x|y\nz|w', '|'), {
        rows: [
          ['x', 'y'],
          ['z', 'w'],
        ],
        truncated: false,
      })
    })

    it('preserves whitespace and ragged rows', () => {
      assert.deepEqual(parseCSV(' a , b \n" c ",d,e', ','), {
        rows: [
          [' a ', ' b '],
          [' c ', 'd', 'e'],
        ],
        truncated: false,
      })
    })

    it('handles empty fields, trailing delimiters, and blank lines', () => {
      assert.deepEqual(parseCSV('a,,c\n,b,\n,,', ','), {
        rows: [
          ['a', '', 'c'],
          ['', 'b', ''],
          ['', '', ''],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV(',', ','), { rows: [['', '']], truncated: false })
      assert.deepEqual(parseCSV('a,b,\n', ','), { rows: [['a', 'b', '']], truncated: false })
      assert.deepEqual(parseCSV('a,b\n\nc,d\n', ','), {
        rows: [['a', 'b'], [''], ['c', 'd']],
        truncated: false,
      })
      assert.deepEqual(parseCSV('\n', ','), { rows: [['']], truncated: false })
    })

    it('preserves CJK and emoji content', () => {
      assert.deepEqual(parseCSV('姓名,备注\n张三,"你好，世界 🎉"', ','), {
        rows: [
          ['姓名', '备注'],
          ['张三', '你好，世界 🎉'],
        ],
        truncated: false,
      })
    })
  })

  describe('RFC 4180 quoting and multiline fields', () => {
    it('handles quoted delimiters and escaped double quotes', () => {
      assert.deepEqual(parseCSV('"a,b","say ""hi""","""""",""""', ','), {
        rows: [['a,b', 'say "hi"', '""', '"']],
        truncated: false,
      })
      assert.deepEqual(parseCSV('"""quoted""",a,"",b', ','), {
        rows: [['"quoted"', 'a', '', 'b']],
        truncated: false,
      })
      assert.deepEqual(parseCSV('""', ','), { rows: [['']], truncated: false })
      assert.deepEqual(parseCSV('""\n""', ','), { rows: [[''], ['']], truncated: false })
      assert.deepEqual(parseCSV('","', ','), { rows: [[',']], truncated: false })
      assert.deepEqual(parseCSV('"\n"', ','), { rows: [['\n']], truncated: false })
    })

    it('handles LF, CRLF, and CR inside quoted fields', () => {
      const input = 'id,note\r\n1,"line1\nline2"\r\n2,"win1\r\nwin2"\r\n3,"mac1\rmac2"\r\n'
      assert.deepEqual(parseCSV(input, ','), {
        rows: [
          ['id', 'note'],
          ['1', 'line1\nline2'],
          ['2', 'win1\r\nwin2'],
          ['3', 'mac1\rmac2'],
        ],
        truncated: false,
      })
    })

    it('handles complex multiline fields with quotes and delimiters', () => {
      const input = '"col1","col2"\n"a, ""b""\nc, ""d""","end"'
      assert.deepEqual(parseCSV(input, ','), {
        rows: [
          ['col1', 'col2'],
          ['a, "b"\nc, "d"', 'end'],
        ],
        truncated: false,
      })
    })

    it('handles malformed quotes gracefully without throwing', () => {
      assert.deepEqual(parseCSV('a,"unclosed\nline2', ','), {
        rows: [['a', 'unclosed\nline2']],
        truncated: false,
      })
      assert.deepEqual(parseCSV('foo"bar,"baz"qux', ','), {
        rows: [['foo"bar', 'bazqux']],
        truncated: false,
      })
    })
  })

  describe('BOM and line endings', () => {
    it('strips leading UTF-8 BOM for both unquoted and quoted first fields', () => {
      assert.deepEqual(parseCSV('\uFEFFa,b\n1,2', ','), {
        rows: [
          ['a', 'b'],
          ['1', '2'],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV('\uFEFF"a,b",c\r\n1,2\r\n', ','), {
        rows: [
          ['a,b', 'c'],
          ['1', '2'],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV('\uFEFF', ','), { rows: [], truncated: false })
    })

    it('keeps non-leading U+FEFF intact', () => {
      assert.deepEqual(parseCSV('a,\uFEFFb', ','), {
        rows: [['a', '\uFEFFb']],
        truncated: false,
      })
    })

    it('supports CRLF, LF, CR, mixed endings, and trailing newline without extra row', () => {
      assert.deepEqual(parseCSV('a,b\r\nc,d\r\n', ','), {
        rows: [
          ['a', 'b'],
          ['c', 'd'],
        ],
        truncated: false,
      })
      assert.deepEqual(parseCSV('a,b\rc,d\ne,f\r\ng,h\r', ','), {
        rows: [
          ['a', 'b'],
          ['c', 'd'],
          ['e', 'f'],
          ['g', 'h'],
        ],
        truncated: false,
      })
    })
  })

  describe('truncation limits (20000 cells, 5000 rows, 128 cols)', () => {
    it('does not truncate at exact 128-column boundary', () => {
      const line = Array.from({ length: 128 }, (_, i) => `c${i}`).join(',')
      const result = parseCSV(`${line}\r\n`, ',')
      assert.equal(result.truncated, false)
      assert.equal(result.rows.length, 1)
      assert.equal(result.rows[0]?.length, 128)
      assert.equal(result.rows[0]?.[0], 'c0')
      assert.equal(result.rows[0]?.[127], 'c127')
    })

    it('truncates rows exceeding 128 columns and continues parsing later rows', () => {
      const row1 = Array.from({ length: 150 }, (_, i) => `r1c${i}`).join(',')
      const row2 = Array.from({ length: 130 }, (_, i) => `r2c${i}`).join(',')
      const result = parseCSV(`${row1}\n${row2}\n`, ',')
      assert.equal(result.truncated, true)
      assert.equal(result.rows.length, 2)
      assert.equal(result.rows[0]?.length, 128)
      assert.equal(result.rows[0]?.[127], 'r1c127')
      assert.equal(result.rows[1]?.length, 128)
      assert.equal(result.rows[1]?.[0], 'r2c0')
      assert.equal(result.rows[1]?.[127], 'r2c127')
    })

    it('respects quoted newlines when skipping overflow columns past 128', () => {
      const prefix = Array.from({ length: 128 }, (_, i) => `c${i}`).join(',')
      const input = `${prefix},"skipped\nmultiline, ""value""",extra\r\nnext0,next1`
      const result = parseCSV(input, ',')
      assert.equal(result.truncated, true)
      assert.equal(result.rows.length, 2)
      assert.equal(result.rows[0]?.length, 128)
      assert.deepEqual(result.rows[1], ['next0', 'next1'])
    })

    it('marks truncated when 128 columns are followed by a trailing delimiter', () => {
      const line = Array.from({ length: 128 }, (_, i) => `${i}`).join(',') + ','
      const result = parseCSV(line, ',')
      assert.equal(result.truncated, true)
      assert.equal(result.rows.length, 1)
      assert.equal(result.rows[0]?.length, 128)
    })

    it('does not truncate at exact 5000-row boundary', () => {
      const input = Array.from({ length: 5000 }, (_, i) => `r${i},v${i}`).join('\r\n') + '\r\n'
      const result = parseCSV(input, ',')
      assert.equal(result.truncated, false)
      assert.equal(result.rows.length, 5000)
      assert.deepEqual(result.rows[4999], ['r4999', 'v4999'])
    })

    it('truncates at 5000 rows when row limit is exceeded', () => {
      const input = Array.from({ length: 5005 }, (_, i) => `r${i},v${i}`).join('\n')
      const result = parseCSV(input, ',')
      assert.equal(result.truncated, true)
      assert.equal(result.rows.length, 5000)
      assert.equal(totalCells(result.rows), 10000)
      assert.deepEqual(result.rows[4999], ['r4999', 'v4999'])
    })

    it('does not truncate at exact 20000-cell boundary', () => {
      const row100 = Array.from({ length: 100 }, (_, i) => `v${i}`).join(',')
      const input1 = Array.from({ length: 200 }, () => row100).join('\n') + '\n'
      const res1 = parseCSV(input1, ',')
      assert.equal(res1.truncated, false)
      assert.equal(res1.rows.length, 200)
      assert.equal(totalCells(res1.rows), 20000)

      // 5000 rows x 4 cols = 20000 cells (simultaneous row & cell boundary)
      const input2 = Array.from({ length: 5000 }, () => 'a,b,c,d').join('\r\n') + '\r\n'
      const res2 = parseCSV(input2, ',')
      assert.equal(res2.truncated, false)
      assert.equal(res2.rows.length, 5000)
      assert.equal(totalCells(res2.rows), 20000)
    })

    it('truncates at 20000 cells across rows and mid-row', () => {
      // Exact row boundary overflow: 201 x 100 = 20100 cells
      const row100 = Array.from({ length: 100 }, () => 'x').join(',')
      const res1 = parseCSV(Array.from({ length: 201 }, () => row100).join('\n'), ',')
      assert.equal(res1.truncated, true)
      assert.equal(res1.rows.length, 200)
      assert.equal(totalCells(res1.rows), 20000)

      // Mid-row overflow: 3000 x 7 = 21000 cells -> 2857 full rows (19999) + 1 cell
      const res2 = parseCSV(Array.from({ length: 3000 }, () => '1,2,3,4,5,6,7').join('\n'), ',')
      assert.equal(res2.truncated, true)
      assert.equal(res2.rows.length, 2858)
      assert.equal(res2.rows[2857]?.length, 1)
      assert.equal(totalCells(res2.rows), 20000)

      // Combined wide + tall overflow: 200 x 150 -> 156 x 128 (19968) + 32 = 20000
      const row150 = Array.from({ length: 150 }, (_, i) => `${i}`).join(',')
      const res3 = parseCSV(Array.from({ length: 200 }, () => row150).join('\n'), ',')
      assert.equal(res3.truncated, true)
      assert.equal(res3.rows.length, 157)
      assert.ok(res3.rows.every((r) => r.length <= 128))
      assert.equal(res3.rows[156]?.length, 32)
      assert.equal(totalCells(res3.rows), 20000)
    })

    it('stops early on very large inputs', () => {
      const huge = 'a,b,c,d,e\n'.repeat(100_000)
      const start = performance.now()
      const result = parseCSV(huge, ',')
      const elapsed = performance.now() - start
      assert.equal(result.truncated, true)
      assert.equal(result.rows.length, 4000)
      assert.equal(totalCells(result.rows), 20000)
      assert.ok(elapsed < 1000, `expected fast early stop, took ${elapsed}ms`)
    })
  })
})
