-- 扩展 RSI 候选可变层作用域，支持 M2 的 UIG 自迭代轨道与 M3 预留的业务 Task-Agent 子轨。
-- 只追加：不改动 001..011 及既有历史数据，保持所有既有 general / repo-aap 候选完全兼容。

ALTER TABLE rsi_candidates
  DROP CONSTRAINT IF EXISTS rsi_candidates_scope_layer_check;

ALTER TABLE rsi_candidates
  ADD CONSTRAINT rsi_candidates_scope_layer_check
  CHECK (scope_layer IN ('general', 'repo-aap', 'uig', 'business'));
