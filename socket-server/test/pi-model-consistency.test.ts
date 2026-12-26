import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

/**
 * CAS-281 清债项 1：PI_MODEL 一致性。
 *
 * docs/13 §四.1 的债 —— .env.example 与 deploy/bootstrap-ec2.sh 曾写裸模型 ID
 * （deepseek-flash），与「PI_MODEL 必须 provider/model 前缀」的部署规则矛盾，
 * bootstrap 起出来的实例会无声死掉（见 docs/deploy.md §0）。
 *
 * 修复早已随 df6c4ab 落地；这里把两份配置文件钉进回归测试，防止再漂移。
 * 仓库根 = 本文件上三级（socket-server/test/ → 仓库根）。
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function envValue(file: string, key: string): string | undefined {
  const text = readFileSync(join(REPO_ROOT, file), 'utf8')
  const m = text.match(new RegExp(`^${key}=([^\\n#]+)`, 'm'))
  return m?.[1]?.trim()
}

test('.env.example 的 PI_MODEL 使用 provider/model 前缀格式', () => {
  const model = envValue('.env.example', 'PI_MODEL')
  assert.ok(model, '.env.example 应设置 PI_MODEL')
  assert.match(model!, /^[a-z0-9-]+\//, `PI_MODEL 必须是 provider/model 前缀格式，当前: ${model}`)
})

test('deploy/bootstrap-ec2.sh 的 PI_MODEL 使用 provider/model 前缀格式', () => {
  const model = envValue('deploy/bootstrap-ec2.sh', 'PI_MODEL')
  assert.ok(model, 'bootstrap-ec2.sh 应设置 PI_MODEL')
  assert.match(model!, /^[a-z0-9-]+\//, `PI_MODEL 必须是 provider/model 前缀格式，当前: ${model}`)
})

test('两份配置的 provider 与 model 前缀一致', () => {
  const exampleModel = envValue('.env.example', 'PI_MODEL')!
  const bootstrapModel = envValue('deploy/bootstrap-ec2.sh', 'PI_MODEL')!
  const exampleProvider = envValue('.env.example', 'PI_PROVIDER')
  const bootstrapProvider = envValue('deploy/bootstrap-ec2.sh', 'PI_PROVIDER')
  assert.equal(exampleProvider, bootstrapProvider, 'PI_PROVIDER 应一致')
  assert.equal(
    exampleModel.split('/')[0],
    bootstrapModel.split('/')[0],
    'PI_MODEL 的 provider 前缀应一致',
  )
})
