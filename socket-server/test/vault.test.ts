import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { decryptSecret, encryptSecret } from '../src/vault-crypto.js'
import { parseVaultInjectTtlMs, VaultLifecycle, type VaultTarget } from '../src/vault-lifecycle.js'
import { PgStore } from '../src/store-pg.js'
import { SqliteStore } from '../src/store-sqlite.js'

/**
 * 凭据保险箱（CAS-281 Stage 6 清单第 6 项）。
 * - 加密：AES-256-GCM 往返、密文不含明文、篡改即失败、主密钥可注入；
 * - 存储：CRUD + 按 user 严格隔离（SQLite 实测，PG 同一接口语义对齐）。
 */

const FIXED_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f900102030405060708090a0b0c0d0e0f00'

test('vault-crypto：AES-256-GCM 往返，密文不含明文', () => {
  const env = { VAULT_MASTER_KEY: FIXED_KEY }
  const secret = 'sk-live-9x8y7z6w5v4u3t2s1r0q\n多行也行'
  const cipher = encryptSecret(secret, env)
  assert.ok(cipher.startsWith('v1:'))
  assert.ok(!cipher.includes('sk-live'))
  assert.equal(decryptSecret(cipher, env), secret)
})

test('vault-crypto：不同密钥解不开，篡改 authTag 失败', () => {
  const cipher = encryptSecret('top-secret-value', { VAULT_MASTER_KEY: FIXED_KEY })
  assert.throws(() => decryptSecret(cipher, { VAULT_MASTER_KEY: FIXED_KEY.slice(0, 62) + 'ff' }))
  const parts = cipher.split(':')
  const tampered = `v1:${parts[1]}:${Buffer.from('deadbeef').toString('base64')}:${parts[3]}`
  assert.throws(() => decryptSecret(tampered, { VAULT_MASTER_KEY: FIXED_KEY }))
})

test('vault-crypto：明文主密钥不合法要喊出来', () => {
  assert.throws(() => encryptSecret('x', { VAULT_MASTER_KEY: 'not-hex' }), /64 位十六进制/)
})

function sqlite() {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-vault-'))
  return new SqliteStore(join(dir, 't.db'))
}

test('store：保险箱 CRUD + 按 user 隔离（SQLite 实测）', async () => {
  const store = sqlite()
  try {
    const rec = await store.putSecret({
      id: 'sec-1', userId: 'alice', name: 'GITHUB_TOKEN',
      ciphertext: encryptSecret('ghp_xxx', { VAULT_MASTER_KEY: FIXED_KEY }),
      now: 1000,
    })
    assert.equal(rec.name, 'GITHUB_TOKEN')

    // 同名覆盖
    await store.putSecret({
      id: 'sec-2', userId: 'alice', name: 'GITHUB_TOKEN',
      ciphertext: encryptSecret('ghp_yyy', { VAULT_MASTER_KEY: FIXED_KEY }),
      now: 2000,
    })
    const list = await store.listSecrets('alice')
    assert.equal(list.length, 1)
    assert.equal(decryptSecret(list[0].ciphertext, { VAULT_MASTER_KEY: FIXED_KEY }), 'ghp_yyy')

    // 隔离：bob 看不见 alice 的
    assert.equal((await store.listSecrets('bob')).length, 0)
    assert.equal(await store.getSecret('bob', 'GITHUB_TOKEN'), undefined)

    // 删除
    assert.equal(await store.deleteSecret('alice', 'GITHUB_TOKEN'), true)
    assert.equal(await store.deleteSecret('alice', 'GITHUB_TOKEN'), false)
    assert.equal((await store.listSecrets('alice')).length, 0)
  } finally {
    await store.close()
  }
})

test('store：开放模式（null user）落 default key，与 sandbox 计费口径一致', async () => {
  const store = sqlite()
  try {
    await store.putSecret({
      id: 'sec-open', userId: 'default', name: 'OPEN_KEY',
      ciphertext: encryptSecret('v', { VAULT_MASTER_KEY: FIXED_KEY }),
    })
    const got = await store.getSecret(null, 'OPEN_KEY')
    assert.ok(got)
    assert.equal((await store.listSecrets(null))[0].name, 'OPEN_KEY')
  } finally {
    await store.close()
  }
})

test('PgStore 实现 CommercialStore/CoreStore 的保险箱接口（结构对齐）', () => {
  const proto = PgStore.prototype as unknown as Record<string, unknown>
  for (const m of ['listSecrets', 'putSecret', 'getSecret', 'deleteSecret']) {
    assert.equal(typeof proto[m], 'function', `PgStore 缺 ${m}`)
  }
})

function fsVaultTarget(dir: string): VaultTarget {
  return {
    async writeVaultSecret(name, plain) {
      const fs = await import('node:fs/promises')
      const vaultDir = join(dir, 'vault')
      const file = join(vaultDir, name)
      await fs.mkdir(vaultDir, { recursive: true, mode: 0o700 })
      await fs.chmod(vaultDir, 0o700)
      await fs.writeFile(file, `${plain}\n`, { encoding: 'utf8', mode: 0o600 })
      await fs.chmod(file, 0o600)
      return file
    },
    async deleteVaultSecret(name) {
      const fs = await import('node:fs/promises')
      await fs.rm(join(dir, 'vault', name), { force: true })
    },
    async clearVaultSecrets() {
      const fs = await import('node:fs/promises')
      await fs.rm(join(dir, 'vault'), { recursive: true, force: true })
    },
    async writeFile() {},
    async deleteFile() { return false },
  }
}

test('VaultLifecycle：700/600 落盘、TTL 到期自动删除、重注刷新计时', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-vl-'))
  try {
    const target = fsVaultTarget(dir)
    const lc = new VaultLifecycle(60)
    const r1 = await lc.inject('u1', target, 'API_KEY', 'secret-1')
    assert.equal(r1.path, join(dir, 'vault', 'API_KEY'))
    assert.equal(r1.ttlSeconds, 1)
    assert.equal(readFileSync(r1.path, 'utf8').trim(), 'secret-1')
    assert.equal(statSync(join(dir, 'vault')).mode & 0o777, 0o700)
    assert.equal(statSync(r1.path).mode & 0o777, 0o600)
    assert.equal(lc.pendingCount('u1'), 1)

    // 35ms 后重注应刷新 TTL
    await new Promise((r) => setTimeout(r, 35))
    await lc.inject('u1', target, 'API_KEY', 'secret-2')
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(existsSync(r1.path), true)
    assert.equal(readFileSync(r1.path, 'utf8').trim(), 'secret-2')

    // 再过 50ms 超过新 TTL，文件自动清除
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(existsSync(r1.path), false)
    assert.equal(lc.pendingCount('u1'), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('VaultLifecycle：revoke 立即删除单个凭据，clearScope 清空整个作用域', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassia-vl-'))
  try {
    const target = fsVaultTarget(dir)
    const lc = new VaultLifecycle(60_000)
    const a = await lc.inject('u1', target, 'A', 'val-a')
    const b = await lc.inject('u1', target, 'B', 'val-b')
    assert.equal(lc.pendingCount('u1'), 2)

    await lc.revoke('u1', target, 'A')
    assert.equal(existsSync(a.path), false)
    assert.equal(existsSync(b.path), true)
    assert.equal(lc.pendingCount('u1'), 1)

    await lc.clearScope('u1', target)
    assert.equal(existsSync(b.path), false)
    assert.equal(existsSync(join(dir, 'vault')), false)
    assert.equal(lc.pendingCount('u1'), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseVaultInjectTtlMs：空/非法回默认 15 分钟，0 关闭定时清理', () => {
  assert.equal(parseVaultInjectTtlMs(undefined), 15 * 60 * 1000)
  assert.equal(parseVaultInjectTtlMs(''), 15 * 60 * 1000)
  assert.equal(parseVaultInjectTtlMs('-5'), 15 * 60 * 1000)
  assert.equal(parseVaultInjectTtlMs('abc'), 15 * 60 * 1000)
  assert.equal(parseVaultInjectTtlMs('0'), 0)
  assert.equal(parseVaultInjectTtlMs('30000'), 30000)
})
