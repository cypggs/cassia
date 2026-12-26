/**
 * 凭据保险箱加密（CAS-281 Stage 5）。
 *
 * AES-256-GCM：机密性 + 完整性一次到位，密文带认证标签，篡改即解密失败。
 * 主密钥来源（优先级）：
 *   1. env VAULT_MASTER_KEY（64 位十六进制 = 32 字节）—— 生产必须显式配置；
 *   2. ~/.config/cassia/vault-key（600）—— 本地开发缺省生成一次并复用，
 *      避免每次重启换密钥导致旧密文解不开。
 *
 * 密文格式：v1:<iv b64>:<authTag b64>:<cipher b64>。版本号前缀留给将来换算法。
 * 这个文件不 import store —— 纯加解密，主密钥永远不进日志/返回值。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const KEY_PATH = join(homedir(), '.config', 'cassia', 'vault-key')

let cached: { hex: string; key: Buffer } | null = null

export function getVaultMasterKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const fromEnv = env.VAULT_MASTER_KEY?.trim()
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) {
      throw new Error('VAULT_MASTER_KEY 必须是 64 位十六进制（32 字节）')
    }
    // env 注入始终优先，且按内容缓存（测试/轮换密钥时不会串）
    if (cached?.hex === fromEnv.toLowerCase()) return cached.key
    cached = { hex: fromEnv.toLowerCase(), key: Buffer.from(fromEnv, 'hex') }
    return cached.key
  }
  if (cached) return cached.key
  try {
    mkdirSync(join(homedir(), '.config', 'cassia'), { recursive: true, mode: 0o700 })
    if (existsSync(KEY_PATH)) {
      const hex = readFileSync(KEY_PATH, 'utf8').trim().toLowerCase()
      if (/^[0-9a-f]{64}$/.test(hex)) {
        cached = { hex, key: Buffer.from(hex, 'hex') }
        return cached.key
      }
    }
    const key = randomBytes(32)
    writeFileSync(KEY_PATH, key.toString('hex'), { mode: 0o600 })
    cached = { hex: key.toString('hex'), key }
    return key
  } catch (e) {
    throw new Error(
      `凭据保险箱主密钥不可用：请配置 VAULT_MASTER_KEY（64 位十六进制）或允许写入 ${KEY_PATH}（600）。` +
        ` (${e instanceof Error ? e.message : e})`,
    )
  }
}

export function encryptSecret(plain: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = getVaultMasterKey(env)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
}

export function decryptSecret(payload: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = getVaultMasterKey(env)
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('凭据密文格式不支持（仅 v1）')
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64'))
  decipher.setAuthTag(Buffer.from(parts[2], 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8')
}
