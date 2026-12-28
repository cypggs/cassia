/**
 * 沙箱内已注入凭据的生命周期管理（CAS-288 P1 硬化）。
 *
 * 目标：缩小明文凭据在沙箱内的存活窗口：
 *   1. 容器/云沙箱内优先落内存盘 `/tmp/cassia-vault/<name>`（tmpfs，不进持久卷，
 *      容器重启自动清空），目录 700、文件 600；
 *   2. 默认 15 分钟 TTL 自动删除（`VAULT_INJECT_TTL_MS`，设 0 关闭定时清理）；
 *   3. 用户从保险箱删除条目时立即撤销沙箱副本；
 *   4. 沙箱休眠（dormant）或销毁时清空该作用域下全部已注入凭据。
 */

export const SANDBOX_VAULT_DIR = '/tmp/cassia-vault'
export const DEFAULT_VAULT_INJECT_TTL_MS = 15 * 60 * 1000

export interface VaultTarget {
  writeVaultSecret?(name: string, plain: string): Promise<string>
  deleteVaultSecret?(name: string): Promise<void>
  clearVaultSecrets?(): Promise<void>
  writeFile(rel: string, data: Buffer): Promise<void>
  deleteFile(rel: string): Promise<boolean>
}

export function parseVaultInjectTtlMs(raw?: string): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_VAULT_INJECT_TTL_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_VAULT_INJECT_TTL_MS
  return Math.floor(n)
}

interface TrackedSecret {
  timer?: ReturnType<typeof setTimeout>
  target: VaultTarget
}

export class VaultLifecycle {
  private scopes = new Map<string, Map<string, TrackedSecret>>()

  constructor(private readonly ttlMs: number = DEFAULT_VAULT_INJECT_TTL_MS) {}

  async inject(
    scope: string,
    target: VaultTarget,
    name: string,
    plain: string,
    fallbackPath?: string,
  ): Promise<{ path: string; ttlSeconds: number }> {
    const path = target.writeVaultSecret
      ? await target.writeVaultSecret(name, plain)
      : await (async () => {
          await target.writeFile(`.cassia-vault/${name}`, Buffer.from(`${plain}\n`, 'utf8'))
          return fallbackPath ?? `.cassia-vault/${name}`
        })()

    let bucket = this.scopes.get(scope)
    if (!bucket) {
      bucket = new Map()
      this.scopes.set(scope, bucket)
    }
    const prev = bucket.get(name)
    if (prev?.timer) clearTimeout(prev.timer)

    const entry: TrackedSecret = { target }
    if (this.ttlMs > 0) {
      entry.timer = setTimeout(() => {
        const cur = this.scopes.get(scope)
        if (cur?.get(name) === entry) {
          cur.delete(name)
          if (cur.size === 0) this.scopes.delete(scope)
        }
        void removeOne(target, name)
      }, this.ttlMs)
      entry.timer.unref?.()
    }
    bucket.set(name, entry)
    return { path, ttlSeconds: this.ttlMs > 0 ? Math.ceil(this.ttlMs / 1000) : 0 }
  }

  async revoke(scope: string, target: VaultTarget | undefined, name: string): Promise<void> {
    const bucket = this.scopes.get(scope)
    const entry = bucket?.get(name)
    if (entry?.timer) clearTimeout(entry.timer)
    bucket?.delete(name)
    if (bucket && bucket.size === 0) this.scopes.delete(scope)
    const effective = target ?? entry?.target
    if (effective) await removeOne(effective, name)
  }

  async clearScope(scope: string, target?: VaultTarget): Promise<void> {
    const bucket = this.scopes.get(scope)
    const targets = new Set<VaultTarget>()
    if (target) targets.add(target)
    if (bucket) {
      for (const entry of bucket.values()) {
        if (entry.timer) clearTimeout(entry.timer)
        targets.add(entry.target)
      }
      this.scopes.delete(scope)
    }
    for (const t of targets) {
      if (t.clearVaultSecrets) {
        await t.clearVaultSecrets().catch(() => {})
      } else if (bucket) {
        for (const name of bucket.keys()) {
          await removeOne(t, name)
        }
      }
    }
  }

  pendingCount(scope?: string): number {
    if (scope !== undefined) return this.scopes.get(scope)?.size ?? 0
    let total = 0
    for (const b of this.scopes.values()) total += b.size
    return total
  }
}

async function removeOne(target: VaultTarget, name: string): Promise<void> {
  if (target.deleteVaultSecret) {
    await target.deleteVaultSecret(name).catch(() => {})
  } else {
    await target.deleteFile(`.cassia-vault/${name}`).catch(() => {})
  }
}
