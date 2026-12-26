-- 2A-2：内容保存幂等记录需要保存「待提交的目标正文 / 基线版本」，响应丢失后可判定是否已提交。
ALTER TABLE content_ops ADD COLUMN base_sha TEXT;
ALTER TABLE content_ops ADD COLUMN desired_text TEXT;
