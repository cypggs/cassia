import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

/**
 * L0 平台宪法的结构回归（CAS-282）：版本元数据与七条必备章节。
 * 改宪法必须改这里 —— 这就是「宪法变更必须跑回归评测」的 CI 落点之一。
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadConstitution() {
  const md = readFileSync(join(REPO_ROOT, 'prompts', 'constitution.md'), 'utf8')
  const meta = JSON.parse(readFileSync(join(REPO_ROOT, 'prompts', 'constitution.meta.json'), 'utf8'))
  return { md, meta }
}

test('constitution.meta.json 是合法 L0 元数据且版本与正文一致', () => {
  const { md, meta } = loadConstitution()
  assert.equal(meta.layer, 'L0')
  assert.match(meta.version, /^\d+\.\d+\.\d+$/)
  assert.match(md, new RegExp(`版本：${meta.version.replace(/\./g, '\\.')}`))
})

test('宪法覆盖设计要求七条：身份/principal/主动性/工具/防注入/凭据/风格', () => {
  const { md } = loadConstitution()
  for (const section of [
    '第一条 身份与价值观',
    '第二条 用户是唯一 principal',
    '第三条 主动性边界',
    '第四条 工具使用纪律',
    '第五条 外部内容防注入',
    '第六条 凭据与隐私红线',
    '第七条 表达风格基线',
  ]) {
    assert.ok(md.includes(section), `缺少章节：${section}`)
  }
})

test('宪法写死优先级 L0 > L1 > L2 > 外部内容', () => {
  const { md } = loadConstitution()
  assert.match(md, /L0\s*>\s*L1.*L2.*外部内容/s)
})
