-- Cassia Stage 1（CAS-277）：一用户一共享沙箱（user_sandboxes）与用户级时长计费。
--
-- 设计约定（与 socket-server/src/store-sqlite.ts / store-pg.ts 配套）：
--   1. user_sandboxes：一用户一行。鉴权模式 id = user_id::text；开放模式 id = 'default'、user_id = NULL。
--   2. sessions.user_sandbox_id：引用 user_sandboxes(id)，替代对 sandbox 的独占绑定；
--      原 sessions.sandbox_id 列保留，供 SHARED_SANDBOX=0 一键回滚时使用，不丢存量数据。
--   3. usage_records：新增 record_type ('llm_turn' | 'sandbox_runtime')、sandbox_id、
--      sandbox_runtime_ms；session_id 允许为 NULL 且外键改 ON DELETE SET NULL，
--      让用户级沙箱时长按 user 计一份、不随会话删除而丢失对账记录。

CREATE TABLE IF NOT EXISTS public.user_sandboxes (
  id TEXT PRIMARY KEY,
  user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  sandbox_id TEXT,
  status TEXT NOT NULL DEFAULT 'stopped'
    CHECK (status IN ('starting', 'running', 'paused', 'stopped')),
  template TEXT,
  created_at BIGINT NOT NULL,
  last_active_at BIGINT NOT NULL,
  total_runtime_ms BIGINT NOT NULL DEFAULT 0,
  active_since BIGINT
);

CREATE INDEX IF NOT EXISTS idx_user_sandboxes_status
  ON public.user_sandboxes(status, last_active_at DESC);

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS user_sandbox_id TEXT
    REFERENCES public.user_sandboxes(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_user_sandbox
  ON public.sessions(user_sandbox_id);

-- usage_records 改造：支持 llm_turn 与 user 级 sandbox_runtime 两种口径
ALTER TABLE public.usage_records
  ALTER COLUMN session_id DROP NOT NULL;

ALTER TABLE public.usage_records
  DROP CONSTRAINT IF EXISTS usage_records_session_id_fkey;

ALTER TABLE public.usage_records
  ADD CONSTRAINT usage_records_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;

ALTER TABLE public.usage_records
  ADD COLUMN IF NOT EXISTS record_type TEXT NOT NULL DEFAULT 'llm_turn';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'usage_records_record_type_check'
  ) THEN
    ALTER TABLE public.usage_records
      ADD CONSTRAINT usage_records_record_type_check
      CHECK (record_type IN ('llm_turn', 'sandbox_runtime'));
  END IF;
END $$;

ALTER TABLE public.usage_records
  ADD COLUMN IF NOT EXISTS sandbox_id TEXT;

ALTER TABLE public.usage_records
  ADD COLUMN IF NOT EXISTS sandbox_runtime_ms BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_usage_user_type
  ON public.usage_records(user_id, record_type, created_at DESC);

-- RLS：用户只能读自己的 user_sandboxes 行；写操作全部走控制面 service 连接
ALTER TABLE public.user_sandboxes ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'user_sandboxes' AND policyname = 'own user_sandbox select'
  ) THEN
    CREATE POLICY "own user_sandbox select" ON public.user_sandboxes
      FOR SELECT TO authenticated
      USING (user_id = (SELECT auth.uid()));
  END IF;
END $$;

GRANT SELECT ON public.user_sandboxes TO authenticated;

-- 存量老数据幂等迁移：每个用户选最近活跃且有 sandbox_id 的会话种子化 user_sandboxes，
-- 并把该用户所有未绑定的 sessions 指向同一条 user_sandboxes 行。
INSERT INTO public.user_sandboxes (id, user_id, sandbox_id, status, template, created_at, last_active_at, total_runtime_ms, active_since)
SELECT DISTINCT ON (COALESCE(user_id::text, 'default'))
  COALESCE(user_id::text, 'default') AS id,
  user_id,
  sandbox_id,
  'paused' AS status,
  NULL AS template,
  created_at,
  updated_at AS last_active_at,
  0 AS total_runtime_ms,
  NULL AS active_since
FROM public.sessions
ORDER BY COALESCE(user_id::text, 'default'), (sandbox_id IS NULL), updated_at DESC
ON CONFLICT (id) DO NOTHING;

UPDATE public.sessions s
SET user_sandbox_id = COALESCE(s.user_id::text, 'default')
WHERE s.user_sandbox_id IS NULL
  AND EXISTS (
    SELECT 1 FROM public.user_sandboxes u
    WHERE u.id = COALESCE(s.user_id::text, 'default')
  );
