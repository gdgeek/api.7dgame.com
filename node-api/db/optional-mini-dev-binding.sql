-- Optional, development-only. Run explicitly on bujiaban_development, never on app startup.
CREATE TABLE wechat_mini_dev_binding (
  user_id INT NOT NULL,
  subject_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  union_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  UNIQUE KEY uq_dev_subject (subject_hash),
  UNIQUE KEY uq_dev_union (union_hash),
  CONSTRAINT fk_mini_dev_user FOREIGN KEY (user_id) REFERENCES user (id) ON DELETE CASCADE
) ENGINE=InnoDB;
