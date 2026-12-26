-- Cassia Stage 2（CAS-278）：主聊天 + 旁聊模式（kind / archived_at / last_activity_at）。
--
-- 设计约定（与 socket-server/src/store-sqlite.ts / store-pg.ts 配套）：
--   1. sessions 新增：
--      - kind TEXT NOT NULL DEFAULT 'side' CHECK (kind IN ('main', 'side'))
--      - archived_at BIGINT（NULL = 活跃，非空 = 已归档 ms epoch；main 不可归档）
--      - last_activity_at BIGINT NOT NULL DEFAULT 0（最近实质对话/工具活跃时间，用于侧栏排序）
--   2. 唯一主聊天约束（数据库级部分唯一索引）：
--      - 鉴权用户：每个非空 user_id 最多一行 kind='main'
--      - 开放模式：user_id IS NULL 全局最多一行 kind='main'
--   3. 老数据迁移策略（零丢失、零误改）：
--      - 所有历史会话默认保持 kind='side'（不把旧临时任务错升为不可删的 main）
--      - 回填 last_activity_at = updated_at
--      - 为每个已有用户分组幂等补建一条干净的唯一 main session（标题「主聊天」）

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'side';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'sessions_kind_check'
  ) THEN
    ALTER TABLE public.sessions
      ADD CONSTRAINT sessions_kind_check
      CHECK (kind IN ('main', 'side'));
  END IF;
END $$;

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS archived_at BIGINT;

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS last_activity_at BIGINT NOT NULL DEFAULT 0;

UPDATE public.sessions
SET last_activity_at = updated_at
WHERE last_activity_at IS NULL OR last_activity_at = 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_per_user
  ON public.sessions(user_id)
  WHERE kind = 'main' AND user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_main_open
  ON public.sessions(kind)
  WHERE kind = 'main' AND user_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_list
  ON public.sessions(user_id, archived_at, last_activity_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_chat_session_ts
  ON public.events(session_id, ts DESC)
  WHERE (payload->>'type') = 'chat';

-- 为已有鉴权用户补建唯一 main session（老会话全部保持 side）
INSERT INTO public.sessions
  (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
SELECT
  'main-' || substr(md5(u.user_id::text), 1, 17) AS id,
  '主聊天' AS title,
  (extract(epoch from now()) * 1000)::bigint AS created_at,
  (extract(epoch from now()) * 1000)::bigint AS updated_at,
  (extract(epoch from now()) * 1000)::bigint AS last_activity_at,
  'stopped' AS agent_status,
  u.user_id,
  (SELECT us.id FROM public.user_sandboxes us WHERE us.id = u.user_id::text LIMIT 1) AS user_sandbox_id,
  'main' AS kind,
  NULL AS archived_at
FROM (SELECT DISTINCT user_id FROM public.sessions WHERE user_id IS NOT NULL) u
ON CONFLICT (user_id) WHERE kind = 'main' AND user_id IS NOT NULL DO NOTHING;

-- 若存在开放模式历史会话，补建唯一开放模式 main session
INSERT INTO public.sessions
  (id, title, created_at, updated_at, last_activity_at, agent_status, user_id, user_sandbox_id, kind, archived_at)
SELECT
  'main-default-session00' AS id,
  '主聊天' AS title,
  (extract(epoch from now()) * 1000)::bigint AS created_at,
  (extract(epoch from now()) * 1000)::bigint AS updated_at,
  (extract(epoch from now()) * 1000)::bigint AS last_activity_at,
  'stopped' AS agent_status,
  NULL AS user_id,
  (SELECT us.id FROM public.user_sandboxes us WHERE us.id = 'default' LIMIT 1) AS user_sandbox_id,
  'main' AS kind,
  NULL AS archived_at
WHERE EXISTS (SELECT 1 FROM public.sessions WHERE user_id IS NULL)
ON CONFLICT (kind) WHERE kind = 'main' AND user_id IS NULL DO NOTHING;
