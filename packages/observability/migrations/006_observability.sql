CREATE TABLE usage_traces (
    operation_id billing_key PRIMARY KEY REFERENCES billing_receipts,
    metadata jsonb NOT NULL CHECK (jsonb_typeof(metadata) = 'object'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE SCHEMA protected_replay;
REVOKE ALL ON SCHEMA protected_replay FROM PUBLIC;

-- Retain a tombstone so a delayed capture cannot restore a deleted transcript.
CREATE TABLE protected_replay.records (
    operation_id billing_key PRIMARY KEY REFERENCES usage_traces,
    expires_ms bigint NOT NULL,
    nonce bytea,
    ciphertext bytea,
    CHECK ((nonce IS NULL) = (ciphertext IS NULL))
);

CREATE TABLE protected_replay.audit (
    sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    accessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_id billing_key NOT NULL,
    operation_id billing_key NOT NULL,
    action text NOT NULL CHECK (action IN ('capture','replay','export','delete','expire')),
    purpose text NOT NULL,
    allowed boolean NOT NULL,
    CHECK (purpose = 'evaluation' OR (purpose = 'invalid_purpose' AND NOT allowed))
);
