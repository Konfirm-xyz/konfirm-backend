-- Allow the 'submitting' claim state used by AdminTreasurySettlementsService.submitSigned (#453).
ALTER TABLE treasury_settlement_builds DROP CONSTRAINT IF EXISTS treasury_settlement_builds_status_check;
ALTER TABLE treasury_settlement_builds
    ADD CONSTRAINT treasury_settlement_builds_status_check
    CHECK (status IN ('pending', 'submitting', 'submitted', 'failed'));
