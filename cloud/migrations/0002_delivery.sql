ALTER TABLE events ADD COLUMN wechat_next INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN email_next INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN wechat_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN email_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN via_oauth INTEGER NOT NULL DEFAULT 0 CHECK (via_oauth IN (0, 1));

-- 旧记录没有可识别的授权来源。撤销 Google 授权时仍按原规则清除这些记录。
UPDATE events SET
  wechat_next = CASE WHEN wechat IN ('待发送', '待重试') THEN next_ms ELSE 0 END,
  email_next = CASE WHEN email IN ('待发送', '待重试') THEN next_ms ELSE 0 END,
  wechat_attempts = CASE WHEN wechat = '未开启' THEN 0 ELSE attempts END,
  email_attempts = CASE WHEN email = '未开启' THEN 0 ELSE attempts END,
  via_oauth = 1;
