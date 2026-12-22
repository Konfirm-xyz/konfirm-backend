// Central registry of Postgres advisory-lock keys used by sweepers and guards.
// Every key must be unique: sharing one makes unrelated code paths block or
// silently skip each other (see #457). Add new keys here, never inline.
// (Per-entity locks built with hashtext() are separate and not listed.)
export const KEEPER_LOCK_KEY = 402_001;
export const FACILITATOR_SWEEP_LOCK_KEY = 402_002;
export const FEE_COLLECTION_SWEEP_LOCK_KEY = 402_003;
export const ATTESTATION_LOCK_KEY = 402_004;
export const VOID_LOCK_KEY = 402_005;
export const FEES_SWEEP_LOCK_KEY = 402_006;
export const SPEND_GUARD_LOCK_KEY = 402_007;
export const WEBHOOK_LOCK_KEY = 402_008;
