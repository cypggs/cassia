import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSandboxModelsJson, parseAnthropicBaseUrl, resolveModel, sanitizeBaseUrlForLog } from '../src/models.js'

test('resolveModel respects explicit provider/model, bare IDs, and ANTHROPIC_BASE_URL defaults', () => {
  assert.equal(resolveModel({}), 'deepseek/deepseek-flash')
  assert.equal(resolveModel({ PI_MODEL: 'deepseek/deepseek-flash' }), 'deepseek/deepseek-flash')
  assert.equal(
    resolveModel({ ANTHROPIC_BASE_URL: 'https://agent-gw.kimi.com/coding' }),
    'anthropic/k3.2-flash',
  )
  assert.equal(
    resolveModel({ PI_MODEL: 'k3.2-flash', ANTHROPIC_BASE_URL: 'https://agent-gw.kimi.com/coding' }),
    'anthropic/k3.2-flash',
  )
  assert.equal(
    resolveModel({ PI_MODEL: 'k3.2-flash', PI_PROVIDER: 'anthropic' }),
    'anthropic/k3.2-flash',
  )
  assert.equal(
    resolveModel({ PI_MODEL: 'anthropic/k3.2-flash', PI_PROVIDER: 'anthropic' }),
    'anthropic/k3.2-flash',
  )
})

test('buildSandboxModelsJson configures Anthropic-compatible custom model without leaking API keys', () => {
  assert.equal(JSON.parse(buildSandboxModelsJson('deepseek/deepseek-flash', {})!).providers.deepseek.baseUrl, 'http://127.0.0.1:8331/v1')
  assert.throws(() => parseAnthropicBaseUrl({ ANTHROPIC_BASE_URL: 'not-a-url' }))
  assert.throws(() => parseAnthropicBaseUrl({ ANTHROPIC_BASE_URL: 'file:///etc/passwd' }))

  const raw = buildSandboxModelsJson('anthropic/k3.2-flash', {
    ANTHROPIC_BASE_URL: 'https://agent-gw.kimi.com/coding/',
    ANTHROPIC_API_KEY: 'sk-kimi-secret-should-never-appear',
  })
  assert.ok(raw)
  assert(!raw.includes('sk-kimi-secret'))

  const parsed = JSON.parse(raw)
  assert.equal(parsed.providers.anthropic.baseUrl, 'http://127.0.0.1:8331')
  assert.equal(parsed.providers.anthropic.apiKey, '$CASSIA_SESSION_ID')
  assert.equal(parsed.providers.anthropic.models.length, 1)

  const model = parsed.providers.anthropic.models[0]
  assert.equal(model.id, 'k3.2-flash')
  assert.equal(model.api, 'anthropic-messages')
  assert.equal(model.compat.allowEmptySignature, true)
  assert.equal(model.compat.forceAdaptiveThinking, true)
  assert.equal(model.thinkingLevelMap.off, null)
})

test('buildSandboxModelsJson overrides baseUrl only for built-in Claude models', () => {
  const raw = buildSandboxModelsJson('anthropic/claude-sonnet-4-5', {
    ANTHROPIC_BASE_URL: 'https://proxy.example.com/anthropic/',
  })
  assert.ok(raw)
  const parsed = JSON.parse(raw)
  assert.deepEqual(parsed, {
    providers: {
      anthropic: {
        baseUrl: 'http://127.0.0.1:8331',
        apiKey: '$CASSIA_SESSION_ID',
      },
    },
  })
})

test('sanitizeBaseUrlForLog strips userinfo and query parameters', () => {
  assert.equal(
    sanitizeBaseUrlForLog({ ANTHROPIC_BASE_URL: 'https://user:pass@agent-gw.kimi.com/coding/?key=123' }),
    'https://agent-gw.kimi.com',
  )
})
