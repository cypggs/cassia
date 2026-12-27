-- CAS-286 Stage 7：存量沙箱升级路径。
-- user_sandboxes 增加三列（全部可空，存量行 NULL = 未涉及）：
--   image_tag         创建时生效的沙箱镜像标识（env SANDBOX_IMAGE_TAG 下发）；
--                     存量行 NULL = 旧 runtime 沙箱（Prompt 查看器等新能力不可用，可一键升级）
--   legacy_sandbox_id 升级/回滚换绑后保留的旧沙箱 sandboxId（暂停不删，回滚目标）
--   upgraded_at       最近一次升级/回滚完成时间（毫秒 epoch）
-- 语义对齐 SQLite 版（socket-server/src/store-sqlite.ts migrateSchema）。

ALTER TABLE public.user_sandboxes
  ADD COLUMN IF NOT EXISTS image_tag TEXT,
  ADD COLUMN IF NOT EXISTS legacy_sandbox_id TEXT,
  ADD COLUMN IF NOT EXISTS upgraded_at BIGINT;
