CREATE TABLE task51_stage_b_execution (
  execution_id VARCHAR(128) NOT NULL,
  approval_ref VARCHAR(191) NOT NULL,
  stage_b_sha256 CHAR(64) NOT NULL,
  claim_capability_sha256 CHAR(64) NOT NULL,
  coordinator_origin VARCHAR(255) NOT NULL,
  coordinator_server_publish_sha CHAR(40) NOT NULL,
  state VARCHAR(16) NOT NULL,
  state_version INT UNSIGNED NOT NULL DEFAULT 0,
  claim_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  consumption_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  issued_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  claimed_at DATETIME(3) NULL,
  consumed_at DATETIME(3) NULL,
  claim_receipt_canonical BLOB NULL,
  claim_receipt_sha256 CHAR(64) NULL,
  runner_export_receipt_ref VARCHAR(512) NULL,
  runner_export_receipt_sha256 CHAR(64) NULL,
  consumption_receipt_canonical BLOB NULL,
  consumption_receipt_sha256 CHAR(64) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  production_direct_matrix_evidence_ref VARCHAR(512) NOT NULL,
  production_direct_matrix_subject_digest CHAR(64) NOT NULL,
  PRIMARY KEY (execution_id),
  UNIQUE KEY uq_task51_stage_b_approval_ref (approval_ref),
  UNIQUE KEY uq_task51_stage_b_sha256 (stage_b_sha256),
  UNIQUE KEY uq_task51_stage_b_claim_capability_sha256 (claim_capability_sha256),
  KEY idx_task51_stage_b_state_expiry (state, expires_at),
  KEY idx_task51_stage_b_runner_export_sha256 (runner_export_receipt_sha256),
  CONSTRAINT ck_task51_stage_b_state CHECK (
    state IN ('ISSUED', 'CLAIMED', 'CONSUMED')
  ),
  CONSTRAINT ck_task51_stage_b_counts CHECK (
    (state = 'ISSUED' AND state_version = 0 AND claim_count = 0 AND consumption_count = 0)
    OR (state = 'CLAIMED' AND state_version = 1 AND claim_count = 1 AND consumption_count = 0)
    OR (state = 'CONSUMED' AND state_version = 2 AND claim_count = 1 AND consumption_count = 1)
  ),
  CONSTRAINT ck_task51_stage_b_receipts CHECK (
    (state = 'ISSUED' AND claimed_at IS NULL AND consumed_at IS NULL
      AND claim_receipt_canonical IS NULL AND claim_receipt_sha256 IS NULL
      AND runner_export_receipt_ref IS NULL AND runner_export_receipt_sha256 IS NULL
      AND consumption_receipt_canonical IS NULL AND consumption_receipt_sha256 IS NULL)
    OR (state = 'CLAIMED' AND claimed_at IS NOT NULL AND consumed_at IS NULL
      AND claim_receipt_canonical IS NOT NULL AND claim_receipt_sha256 IS NOT NULL
      AND runner_export_receipt_ref IS NULL AND runner_export_receipt_sha256 IS NULL
      AND consumption_receipt_canonical IS NULL AND consumption_receipt_sha256 IS NULL)
    OR (state = 'CONSUMED' AND claimed_at IS NOT NULL AND consumed_at IS NOT NULL
      AND claim_receipt_canonical IS NOT NULL AND claim_receipt_sha256 IS NOT NULL
      AND runner_export_receipt_ref IS NOT NULL AND runner_export_receipt_sha256 IS NOT NULL
      AND consumption_receipt_canonical IS NOT NULL AND consumption_receipt_sha256 IS NOT NULL)
  ),
  CONSTRAINT ck_task51_stage_b_time_order CHECK (
    issued_at < expires_at
    AND created_at >= issued_at AND created_at < expires_at
    AND updated_at >= created_at AND updated_at < expires_at
    AND (claimed_at IS NULL OR (claimed_at >= issued_at AND claimed_at < expires_at))
    AND (consumed_at IS NULL OR (claimed_at IS NOT NULL AND consumed_at >= claimed_at AND consumed_at < expires_at))
  )
) CHARACTER SET ascii COLLATE ascii_bin ENGINE=InnoDB;

CREATE TABLE task51_stage_b_transition (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  execution_id VARCHAR(128) NOT NULL,
  ordinal SMALLINT UNSIGNED NOT NULL,
  from_state VARCHAR(16) NULL,
  to_state VARCHAR(16) NOT NULL,
  state_version INT UNSIGNED NOT NULL,
  evidence_sha256 CHAR(64) NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_task51_stage_b_transition_ordinal (execution_id, ordinal),
  KEY idx_task51_stage_b_transition_time (occurred_at, execution_id),
  CONSTRAINT fk_task51_stage_b_transition_execution FOREIGN KEY (execution_id)
    REFERENCES task51_stage_b_execution (execution_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ck_task51_stage_b_transition_shape CHECK (
    (ordinal = 0 AND from_state IS NULL AND to_state = 'ISSUED' AND state_version = 0)
    OR (ordinal = 1 AND from_state IS NOT NULL AND from_state = 'ISSUED' AND to_state = 'CLAIMED' AND state_version = 1)
    OR (ordinal = 2 AND from_state IS NOT NULL AND from_state = 'CLAIMED' AND to_state = 'CONSUMED' AND state_version = 2)
  ),
  CONSTRAINT ck_task51_stage_b_transition_evidence_sha256 CHECK (
    evidence_sha256 REGEXP '^[0-9a-f]{64}$'
  )
) CHARACTER SET ascii COLLATE ascii_bin ENGINE=InnoDB;

CREATE TRIGGER trg_task51_stage_b_transition_no_update
  BEFORE UPDATE ON task51_stage_b_transition FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Task 5.1 transition ledger is append-only';

CREATE TRIGGER trg_task51_stage_b_transition_no_delete
  BEFORE DELETE ON task51_stage_b_transition FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Task 5.1 transition ledger is append-only';
