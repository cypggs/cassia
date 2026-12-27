-- Cassia Stage 5（CAS-281）：凭据保险箱最小版。
--
-- 设计约定（与 socket-server/src/store-sqlite.ts / store-pg.ts 配套）：
--   1. 明文永不落库：ciphertext 是 AES-256-GCM 密文（格式 v1:<iv>:<authTag>:<cipher>，base64），
--      由控制面持有的主密钥加密（env VAULT_MASTER_KEY，缺省生成并落 ~/.config/cassia/vault-key，600）。
--   2. agent 不拿明文：注入通道是「控制面解密 → 直写用户沙箱 home 的 .cassia-vault/<name>（600）」，
--      返回值只有路径；明文不进事件流 / 日志 / 模型上下文。
--   3. 按 user 严格隔离（user_key = user_id::text，开放模式 'default'），RLS 兜底。

CREATE TABLE IF NOT EXISTS public.user_secrets (
  id TEXT PRIMARY KEY,
  user_key TEXT NOT NULL,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (user_key, name)
);

CREATE INDEX IF NOT EXISTS idx_user_secrets_user
  ON public.user_secrets(user_key, updated_at DESC);
