-- Any in-flight claim goes back to pending so the narrower CHECK can be restored.
UPDATE treasury_settlement_builds SET status = 'pending' WHERE status = 'submitting';
ALTER TABLE treasury_settlement_builds DROP CONSTRAINT IF EXISTS treasury_settlement_builds_status_check;
ALTER TABLE treasury_settlement_builds
    ADD CONSTRAINT treasury_settlement_builds_status_check
    CHECK (status IN ('pending', 'submitted', 'failed'));
