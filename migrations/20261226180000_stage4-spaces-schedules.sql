-- Cassia Stage 4（CAS-280）：Spaces 交互空间 + 定时任务/条件 Hook/主动汇报。
--
-- 设计约定（与 socket-server/src/store-sqlite.ts / store-pg.ts 配套）：
--   1. spaces & space_runs：每个空间严格归属 user_id（开放模式为 NULL），支持 revision 乐观刷新，
--      space_runs 追踪「空间 submit → Agent 执行 → saveResult 写回」闭环。
--   2. scheduled_tasks & scheduled_task_runs：定时任务（cron）与条件触发型 Hook（hook）严格归属 user_id，
--      记录轻量脚本轮询次数 check_count、模型唤醒次数 wake_count、输出指纹 last_check_hash，
--      以及「今昔对比」判定结论 now_then_verdict / now_then_reason。
--   3. 所有空间数据与摘要在落盘前已完成密钥脱敏，且 PG 开启 RLS 兜底用户隔离。

CREATE TABLE IF NOT EXISTS public.spaces (
  id TEXT PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  icon TEXT,
  html TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  source_session_id TEXT REFERENCES public.sessions(id) ON DELETE SET NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spaces_user
  ON public.spaces(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.space_runs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES public.spaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  result_json TEXT,
  summary TEXT,
  error TEXT,
  created_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_space_runs_space
  ON public.space_runs(space_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_space_runs_user
  ON public.space_runs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.scheduled_tasks (
  id TEXT PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cron', 'hook')),
  schedule_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  prompt TEXT NOT NULL,
  check_script TEXT,
  verify_script TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  last_check_hash TEXT,
  last_check_output TEXT,
  last_check_at BIGINT,
  check_count INTEGER NOT NULL DEFAULT 0,
  wake_count INTEGER NOT NULL DEFAULT 0,
  last_run_at BIGINT,
  next_run_at BIGINT,
  last_run_status TEXT,
  last_run_summary TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user
  ON public.scheduled_tasks(user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
  ON public.scheduled_tasks(status, next_run_at)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.scheduled_task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES public.scheduled_tasks(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('cron', 'hook_change', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('running', 'reported', 'suppressed', 'unchanged', 'baseline', 'failed')),
  agent_awakened BOOLEAN NOT NULL DEFAULT FALSE,
  check_output_before TEXT,
  check_output_after TEXT,
  now_then_verdict TEXT CHECK (now_then_verdict IS NULL OR now_then_verdict IN ('still_valid', 'obsolete_suppressed', 'skipped')),
  now_then_reason TEXT,
  report_event_id TEXT,
  summary TEXT,
  error TEXT,
  started_at BIGINT NOT NULL,
  finished_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
  ON public.scheduled_task_runs(task_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_user
  ON public.scheduled_task_runs(user_id, started_at DESC);

ALTER TABLE public.spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.space_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_task_runs ENABLE ROW LEVEL SECURITY;

-- Direct clients may inspect their own records. All mutations go through
-- the control plane for script checks, redaction and worker ownership.
DROP POLICY IF EXISTS spaces_owner_all ON public.spaces;
DROP POLICY IF EXISTS scheduled_tasks_owner_all ON public.scheduled_tasks;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'spaces' AND policyname = 'spaces_owner_select'
  ) THEN
    CREATE POLICY spaces_owner_select ON public.spaces FOR SELECT USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'space_runs' AND policyname = 'space_runs_owner_select'
  ) THEN
    CREATE POLICY space_runs_owner_select ON public.space_runs FOR SELECT USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scheduled_tasks' AND policyname = 'scheduled_tasks_owner_select'
  ) THEN
    CREATE POLICY scheduled_tasks_owner_select ON public.scheduled_tasks FOR SELECT USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scheduled_task_runs' AND policyname = 'scheduled_task_runs_owner_select'
  ) THEN
    CREATE POLICY scheduled_task_runs_owner_select ON public.scheduled_task_runs FOR SELECT USING (auth.uid() = user_id);
  END IF;
END $$;
