import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistentShell } from '../pi-extension/persistent-shell.js'

test('agent PTY returns Git output without invoking an interactive pager, then remains usable', async () => {
  // The host running the test may already disable paging. Pi's filtered environment does not.
  const inherited = process.env.GIT_PAGER
  delete process.env.GIT_PAGER
  const cwd = mkdtempSync(join(tmpdir(), 'cassia-pager-'))
  const shell = new PersistentShell(cwd)
  let output = ''
  const opts = {
    onData: (b: Buffer) => {
      output += b.toString()
    },
    timeout: 5,
  }
  try {
    writeFileSync(join(cwd, 'a'), 'before\n')
    writeFileSync(join(cwd, 'b'), 'after\n')
    await shell.exec(
      "git -c core.pager='echo PAGER_INTERCEPTED; cat' --paginate diff --no-index a b",
      cwd,
      opts,
    )
    assert.match(output, /after/)
    assert.doesNotMatch(output, /PAGER_INTERCEPTED/)
    assert.equal((await shell.exec('echo next_command', cwd, opts)).exitCode, 0)
    assert.match(output, /next_command/)
  } finally {
    await shell.exec('exit', cwd, opts).catch(() => {})
    if (inherited !== undefined) process.env.GIT_PAGER = inherited
    rmSync(cwd, { recursive: true, force: true })
  }
})
