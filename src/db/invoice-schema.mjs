export async function ensureInvoiceSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_invoice_settings (
    owner_user_id VARCHAR(64) PRIMARY KEY,
    enabled TINYINT(1) NOT NULL DEFAULT 0,
    updated_by VARCHAR(64) NOT NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)

  await pool.query(`CREATE TABLE IF NOT EXISTS ai_invoice_requests (
    id VARCHAR(64) PRIMARY KEY,
    owner_user_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    title_type ENUM('personal','company') NOT NULL,
    title VARCHAR(120) NOT NULL,
    tax_id VARCHAR(20) NOT NULL DEFAULT '',
    email VARCHAR(254) NOT NULL,
    amount_fen BIGINT UNSIGNED NOT NULL,
    order_count SMALLINT UNSIGNED NOT NULL,
    status ENUM('pending','issued','rejected') NOT NULL DEFAULT 'pending',
    invoice_no VARCHAR(64) NULL,
    reject_reason VARCHAR(500) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    processed_at DATETIME(3) NULL,
    processed_by VARCHAR(64) NULL,
    UNIQUE KEY uk_invoice_number (owner_user_id, invoice_no),
    KEY idx_invoice_owner_created (owner_user_id, created_at, id),
    KEY idx_invoice_owner_status (owner_user_id, status, created_at, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)

  // One active document per application. Revocation keeps the audit trail without the file.
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_invoice_deliveries (
    id VARCHAR(64) PRIMARY KEY,
    invoice_id VARCHAR(64) NOT NULL,
    active TINYINT(1) NULL DEFAULT 1,
    invoice_no VARCHAR(64) NOT NULL,
    pdf MEDIUMBLOB NULL,
    issued_by VARCHAR(64) NULL,
    issued_at DATETIME(3) NULL,
    mail_status ENUM('sending','sent','failed') NULL,
    mail_attempts INT UNSIGNED NOT NULL DEFAULT 0,
    mail_started_at DATETIME(3) NULL,
    mail_actor VARCHAR(64) NULL,
    mail_error VARCHAR(100) NULL,
    last_sent_at DATETIME(3) NULL,
    revoked_at DATETIME(3) NULL,
    revoked_by VARCHAR(64) NULL,
    revoke_reason VARCHAR(500) NULL,
    UNIQUE KEY uk_invoice_delivery (invoice_id, active),
    FOREIGN KEY (invoice_id) REFERENCES ai_invoice_requests(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)

  // Rejection releases the unique slot (NULL) without losing the original order list.
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_invoice_orders (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id VARCHAR(64) NOT NULL,
    order_id VARCHAR(64) NOT NULL,
    active TINYINT(1) NULL DEFAULT 1,
    UNIQUE KEY uk_invoice_active_order (order_id, active),
    UNIQUE KEY uk_invoice_order (invoice_id, order_id),
    KEY idx_invoice_order_history (order_id, id),
    FOREIGN KEY (invoice_id) REFERENCES ai_invoice_requests(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
}
