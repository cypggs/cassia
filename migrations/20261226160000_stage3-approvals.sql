-- Cassia Stage 3（CAS-279）：危险动作审批与熔断审计表（approval_audits）。
--
-- 设计约定（与 socket-server/src/store-sqlite.ts / store-pg.ts 配套）：
--   1. 记录每一次危险动作审批与熔断的完整生命周期：
--      谁（user_id / decided_by）、何时（created_at / decided_at / executed_at）、
--      批了什么（category / action / target / params_summary / spec_hash / status）、
--      结果（outcome / outcome_summary）。
--   2. spec_hash 绑定完整规范化参数，换了任何参数旧批准不可复用。
--   3. params_summary / target 经确定性脱敏，永不落入明文密钥。

CREATE TABLE IF NOT EXISTS public.approval_audits (
  id TEXT PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  session_id TEXT NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  job_id TEXT,
  tool_call_id TEXT NOT NULL,
  category TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action TEXT NOT NULL,
  title TEXT NOT NULL,
  target TEXT NOT NULL,
  params_summary TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'timed_out', 'aborted', 'circuit_broken')),
  decided_by TEXT,
  decision_reason TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('executed_ok', 'executed_error', 'blocked')),
  outcome_summary TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  decided_at BIGINT,
  executed_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_approval_audits_session
  ON public.approval_audits(session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_audits_user
  ON public.approval_audits(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_audits_pending
  ON public.approval_audits(status, expires_at)
  WHERE status = 'pending';

ALTER TABLE public.approval_audits ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'approval_audits'
      AND policyname = 'approval_audits_owner_select'
  ) THEN
    CREATE POLICY approval_audits_owner_select ON public.approval_audits
      FOR SELECT USING (auth.uid() = user_id);
  END IF;
END $$;
