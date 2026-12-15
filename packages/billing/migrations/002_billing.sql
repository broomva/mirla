-- Three keys share the cancellation index entry on standard 8 KiB pages.
CREATE DOMAIN billing_key AS text CHECK (octet_length(VALUE) BETWEEN 1 AND 768);

CREATE TABLE billing_accounts (
    kind text NOT NULL CHECK (kind IN ('person', 'workspace')),
    owner_id billing_key NOT NULL,
    PRIMARY KEY (kind, owner_id)
);

CREATE TABLE billing_limits (
    kind text NOT NULL,
    owner_id billing_key NOT NULL,
    resource text NOT NULL CHECK (resource IN
        ('tokens', 'providerMicros', 'toolCalls', 'runtimeMs', 'storageBytes', 'externalMicros')),
    ceiling bigint NOT NULL CHECK (ceiling BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (kind, owner_id, resource),
    FOREIGN KEY (kind, owner_id) REFERENCES billing_accounts
);

CREATE TABLE billing_cancellations (
    person_id billing_key NOT NULL,
    workspace_id billing_key NOT NULL,
    goal_id billing_key NOT NULL,
    PRIMARY KEY (person_id, workspace_id, goal_id)
);

CREATE TABLE billing_receipts (
    operation_id billing_key PRIMARY KEY,
    person_id billing_key NOT NULL,
    workspace_id billing_key NOT NULL,
    goal_id billing_key NOT NULL,
    grant_revision billing_key NOT NULL,
    resource text NOT NULL CHECK (resource IN
        ('tokens', 'providerMicros', 'toolCalls', 'runtimeMs', 'storageBytes', 'externalMicros')),
    maximum bigint NOT NULL CHECK (maximum BETWEEN 1 AND 9007199254740991),
    parent_id billing_key REFERENCES billing_receipts,
    state text NOT NULL CHECK (state IN
        ('pool', 'closed', 'reserved', 'started', 'pending', 'settled', 'cancelled')),
    spent bigint CHECK (spent BETWEEN 0 AND maximum),
    invalid boolean NOT NULL DEFAULT false,
    CHECK ((state = 'settled') = (spent IS NOT NULL)),
    CHECK (parent_id IS NULL OR state NOT IN ('pool', 'closed'))
);
CREATE INDEX billing_person ON billing_receipts (person_id, resource);
CREATE INDEX billing_workspace ON billing_receipts (workspace_id, resource);
CREATE INDEX billing_invalid_person ON billing_receipts (person_id) WHERE invalid;
CREATE INDEX billing_invalid_workspace ON billing_receipts (workspace_id) WHERE invalid;
CREATE INDEX billing_children ON billing_receipts (parent_id);

-- An open pool holds its unallocated remainder. Each child accounts for
-- its own share. Closing a pool releases only that remainder.
CREATE VIEW billing_usage AS
SELECT r.*, allocated,
    CASE WHEN state = 'pool' THEN maximum - allocated
         WHEN state IN ('reserved', 'started', 'pending') THEN maximum
         ELSE 0 END AS held,
    CASE WHEN state = 'closed' THEN maximum - allocated
         WHEN state = 'cancelled' THEN maximum
         WHEN state = 'settled' THEN maximum - spent
         ELSE 0 END AS released
FROM billing_receipts r
CROSS JOIN LATERAL (
    SELECT coalesce(sum(coalesce(c.spent, c.maximum)), 0) AS allocated
    FROM billing_receipts c
    WHERE r.state IN ('pool', 'closed')
      AND c.parent_id = r.operation_id AND c.state <> 'cancelled'
) shares;

CREATE VIEW billing_balances AS
SELECT l.kind, l.owner_id, l.resource, l.ceiling::float8 AS ceiling,
    coalesce(sum(u.held), 0)::float8 AS reserved,
    coalesce(sum(u.spent), 0)::float8 AS spent,
    (l.ceiling - coalesce(sum(u.held), 0) - coalesce(sum(u.spent), 0))::float8 AS available
FROM billing_limits l LEFT JOIN billing_usage u ON l.resource = u.resource AND
    ((l.kind = 'person' AND l.owner_id = u.person_id) OR
     (l.kind = 'workspace' AND l.owner_id = u.workspace_id))
GROUP BY l.kind, l.owner_id, l.resource, l.ceiling;
