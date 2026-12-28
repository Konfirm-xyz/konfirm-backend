-- Allow an owner or admin to revoke an open team invite before it is accepted
-- or expires (issue #545). A revoked invite is rejected at accept time exactly
-- like an expired one. Nullable and additive: existing rows stay valid.
ALTER TABLE member_invites ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
