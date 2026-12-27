-- CAS-282 Stage 6：L1 记忆/人格文件版本历史（回滚用）。
-- 每次写入（用户编辑 / agent 写回 / 回滚）生成一条版本；每文件保留最近 20 版。
-- 语义对齐 SQLite 版（socket-server/src/store-sqlite.ts）：
--   时间戳毫秒 epoch（bigint），user_key 是开放模式/鉴权模式统一的键，
--   user_id 保留真实登录用户（开放模式为 NULL，与 user_secrets 一致）。

CREATE TABLE IF NOT EXISTS public.memory_file_versions (
  id TEXT PRIMARY KEY,
  user_key TEXT NOT NULL,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  size BIGINT NOT NULL,
  source TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memver_user_name
  ON public.memory_file_versions(user_key, name, created_at DESC);

-- 版本历史跟随用户隔离：用户只能看自己的文件版本（PostgREST 直连防线；
-- socket-server 走 service 连接，属主校验在应用层）。
ALTER TABLE public.memory_file_versions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "own memory versions select" ON public.memory_file_versions
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
