-- Apply only on instances with 0059_account_deletion.sql installed.
-- Withdraw all public copies at intake, not at the end of the deletion period.
CREATE TRIGGER tt_wrapped_shares_withdraw AFTER INSERT ON tt_account_deletion_requests
WHEN NEW.status='pending' BEGIN
  DELETE FROM tt_wrapped_shares WHERE user_id=NEW.user_id;
END;

-- Also reject a publish authenticated just before the deletion request.
CREATE TRIGGER tt_wrapped_shares_no_republish BEFORE INSERT ON tt_wrapped_shares
WHEN EXISTS (SELECT 1 FROM tt_account_deletion_requests WHERE user_id=NEW.user_id)
BEGIN SELECT RAISE(IGNORE); END;
