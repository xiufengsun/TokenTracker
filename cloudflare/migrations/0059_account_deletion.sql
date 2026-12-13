-- One request per account. Closing a verified case removes both account identifiers.
CREATE TABLE tt_account_deletion_requests (
  request_id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE,
  session_digest TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed')),
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  due_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 days')),
  completed_at TEXT,
  confirmation_ref TEXT,
  CHECK ((status='pending' AND user_id IS NOT NULL AND session_digest IS NOT NULL
         AND completed_at IS NULL AND confirmation_ref IS NULL)
      OR (status='completed' AND user_id IS NULL AND session_digest IS NULL
         AND completed_at IS NOT NULL AND confirmation_ref IS NOT NULL AND length(trim(confirmation_ref))>0))
) STRICT;
CREATE INDEX tt_account_deletion_due ON tt_account_deletion_requests(due_at) WHERE status='pending';

-- Only credentials and derived public snapshots are discarded on intake.
-- Billing, usage and identity retention are handled in the single-case runbook.
CREATE TRIGGER tt_account_deletion_freeze AFTER INSERT ON tt_account_deletion_requests
WHEN NEW.status='pending' BEGIN
  DELETE FROM tt_auth_sessions WHERE user_id=NEW.user_id;
  DELETE FROM tt_auth_exchange WHERE user_id=NEW.user_id;
  DELETE FROM tt_auth_reset_tokens WHERE user_id=NEW.user_id;
  UPDATE tokentracker_device_tokens SET revoked_at=NEW.requested_at
    WHERE user_id=NEW.user_id AND revoked_at IS NULL;
  UPDATE tokentracker_device_codes SET status='expired'
    WHERE user_id=NEW.user_id AND status='approved';
  UPDATE tokentracker_public_views SET revoked_at=NEW.requested_at,updated_at=NEW.requested_at
    WHERE user_id=NEW.user_id AND revoked_at IS NULL;
  INSERT INTO tokentracker_user_settings(user_id,leaderboard_public,leaderboard_anonymous,show_github_url,created_at,updated_at)
    VALUES(NEW.user_id,0,1,0,NEW.requested_at,NEW.requested_at)
    ON CONFLICT(user_id) DO UPDATE SET leaderboard_public=0,leaderboard_anonymous=1,show_github_url=0,updated_at=excluded.updated_at;
  DELETE FROM tokentracker_leaderboard_snapshots WHERE user_id=NEW.user_id;
END;

-- issueSession checks that exactly one row was inserted before it returns a token.
CREATE TRIGGER tt_account_deletion_no_login BEFORE INSERT ON tt_auth_sessions
WHEN EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(IGNORE); END;

-- A pending grant, an in-flight device login or a mirrored upsert must not undo revocation.
CREATE TRIGGER tt_account_deletion_no_grant BEFORE UPDATE OF status ON tokentracker_device_codes
WHEN NEW.status='approved' AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion pending'); END;
CREATE TRIGGER tt_account_deletion_no_token BEFORE INSERT ON tokentracker_device_tokens
WHEN NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER tt_account_deletion_no_restore BEFORE UPDATE OF revoked_at ON tokentracker_device_tokens
WHEN NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER tt_account_deletion_no_ranking BEFORE INSERT ON tokentracker_leaderboard_snapshots
WHEN EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER tt_account_deletion_no_link BEFORE INSERT ON tokentracker_public_views
WHEN NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion pending'); END;
CREATE TRIGGER tt_account_deletion_no_reopen BEFORE UPDATE OF revoked_at ON tokentracker_public_views
WHEN NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion pending'); END;
CREATE TRIGGER tt_account_deletion_no_new_profile BEFORE INSERT ON tokentracker_user_settings
WHEN (NEW.leaderboard_public OR NOT NEW.leaderboard_anonymous OR NEW.show_github_url)
  AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion pending'); END;
CREATE TRIGGER tt_account_deletion_no_publish BEFORE UPDATE ON tokentracker_user_settings
WHEN (NEW.leaderboard_public OR NOT NEW.leaderboard_anonymous OR NEW.show_github_url)
  AND EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion pending'); END;

-- Do not close a case with outstanding personal data or automatic renewals.
CREATE TRIGGER tt_account_deletion_close BEFORE UPDATE ON tt_account_deletion_requests
WHEN OLD.status<>'pending' OR NEW.status<>'completed' OR NEW.request_id<>OLD.request_id
  OR NEW.requested_at<>OLD.requested_at OR NEW.due_at<>OLD.due_at
  OR EXISTS (SELECT 1 FROM tt_auth_accounts WHERE id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tt_auth_legacy WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_devices WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_device_codes WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_device_skill_inventories WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_cloud_machines WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_cloud_accounts WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_cloud_gift_attempts WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_cloud_subscriptions WHERE user_id=OLD.user_id AND cancel_at_period_end=0
    AND status IN ('pending','active','trialing','past_due','paused'))
  OR EXISTS (SELECT 1 FROM tokentracker_hourly WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_hourly_quarantine WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_account_session_states WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_leaderboard_anomaly_flags WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_leaderboard_snapshots WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_user_badges WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_user_settings WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_public_views WHERE user_id=OLD.user_id)
  OR EXISTS (SELECT 1 FROM tokentracker_profile_likes WHERE target_user_id=OLD.user_id OR liker_id=OLD.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion incomplete'); END;
