import test from 'node:test'
import assert from 'node:assert/strict'
import { format, limit, plain, tryPreview } from '../../components/filePreview'

test('preview formats and size boundary', () => {
  assert.equal(format('子目录/图.SVG'), 'image/svg+xml')
  assert.equal(format('README.md'), 'text')
  assert.equal(format('table.XLSX'), 'office')
  assert.equal(format('film.mp4'), 'video/mp4')
  assert.equal(format('file.constructor'), undefined)
  assert.equal(tryPreview('hello.zip', 17), false)
  assert.equal(tryPreview('hello.log', limit), true)
  assert.equal(tryPreview('hello.log', limit + 1), false)
})
test('unrecognised names can still be text, never executable markup', async () => {
  assert.equal(await plain(new Blob(['中文<script>1</script>'])), '中文<script>1</script>')
  await assert.rejects(plain(new Blob([new Uint8Array([1, 0, 2])])))
  await assert.rejects(plain(new Blob([new Uint8Array([255, 128])])))
})
