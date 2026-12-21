CREATE TABLE `audit_log` (
  `id` int NOT NULL AUTO_INCREMENT,
  `event_type` varchar(50) NOT NULL COMMENT 'Type of security event',
  `user_id` int DEFAULT NULL COMMENT 'User ID (null for anonymous events)',
  `ip_address` varchar(45) DEFAULT NULL COMMENT 'IP address (supports IPv6)',
  `action` varchar(100) NOT NULL COMMENT 'Action performed',
  `resource` varchar(255) DEFAULT NULL COMMENT 'Resource affected',
  `context` json DEFAULT NULL COMMENT 'Additional context data',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When the event occurred',
  PRIMARY KEY (`id`),
  KEY `idx_audit_log_event_type` (`event_type`),
  KEY `idx_audit_log_user_id` (`user_id`),
  KEY `idx_audit_log_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `auth_rule` (
  `name` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `data` blob,
  `created_at` int DEFAULT NULL,
  `updated_at` int DEFAULT NULL,
  PRIMARY KEY (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `code` (
  `id` int NOT NULL AUTO_INCREMENT,
  `lua` mediumtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `js` mediumtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `failed_login_attempt` (
  `id` int NOT NULL AUTO_INCREMENT,
  `username` varchar(255) NOT NULL COMMENT 'Attempted username',
  `ip_address` varchar(45) NOT NULL COMMENT 'IP address of the attempt (supports IPv6)',
  `attempted_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When the attempt occurred',
  `user_agent` text COMMENT 'User agent string',
  PRIMARY KEY (`id`),
  KEY `idx_failed_login_attempt_username` (`username`),
  KEY `idx_failed_login_attempt_ip_address` (`ip_address`),
  KEY `idx_failed_login_attempt_attempted_at` (`attempted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `feedback` (
  `id` int NOT NULL,
  `reporter` int NOT NULL,
  `repairer` int DEFAULT NULL,
  `state_id` int DEFAULT NULL,
  `describe_id` int NOT NULL,
  `bug` text NOT NULL,
  `debug` text,
  `infomation` text,
  `create_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `fixed_at` timestamp NULL DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `feedback_describe` (
  `id` int NOT NULL,
  `describe` varchar(128) DEFAULT NULL,
  `order` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `feedback_state` (
  `id` int NOT NULL,
  `state` varchar(128) DEFAULT NULL,
  `order` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `info` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(10) NOT NULL,
  `company` varchar(50) NOT NULL,
  `tel` varchar(11) NOT NULL,
  `reason` varchar(255) NOT NULL,
  `invitation` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `tel` (`tel`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `local` (
  `id` int NOT NULL AUTO_INCREMENT,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `value` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `menu` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL,
  `parent` int DEFAULT NULL,
  `route` varchar(255) DEFAULT NULL,
  `order` int DEFAULT NULL,
  `data` blob,
  PRIMARY KEY (`id`),
  KEY `parent` (`parent`),
  CONSTRAINT `menu_ibfk_1` FOREIGN KEY (`parent`) REFERENCES `menu` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `migration` (
  `version` varchar(180) NOT NULL,
  `apply_time` int DEFAULT NULL,
  PRIMARY KEY (`version`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `password_history` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL COMMENT 'User ID',
  `password_hash` varchar(255) NOT NULL COMMENT 'Hashed password',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When the password was created',
  PRIMARY KEY (`id`),
  KEY `idx_password_history_user_id` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `property` (
  `id` int NOT NULL AUTO_INCREMENT,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `info` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `security_config` (
  `id` int NOT NULL AUTO_INCREMENT,
  `key` varchar(255) NOT NULL COMMENT 'Configuration key',
  `value` text NOT NULL COMMENT 'Configuration value',
  `updated_by` int DEFAULT NULL COMMENT 'User ID who last updated',
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Last update time',
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`),
  KEY `idx_security_config_key` (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `source_message` (
  `id` int NOT NULL AUTO_INCREMENT,
  `category` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL DEFAULT 'app',
  `message` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`),
  KEY `idx_source_message_category` (`category`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `tags` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `token` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `token` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `updated_at` datetime DEFAULT NULL,
  `overdue_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `token_revocation` (
  `id` int NOT NULL AUTO_INCREMENT,
  `jti` varchar(255) NOT NULL COMMENT 'JWT ID - unique token identifier',
  `user_id` int NOT NULL COMMENT 'User ID who owns the token',
  `revoked_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'When the token was revoked',
  `expires_at` timestamp NULL DEFAULT NULL COMMENT 'Original token expiration time',
  `reason` varchar(255) DEFAULT NULL COMMENT 'Reason for revocation',
  PRIMARY KEY (`id`),
  UNIQUE KEY `jti` (`jti`),
  KEY `idx_token_revocation_jti` (`jti`),
  KEY `idx_token_revocation_user_id` (`user_id`),
  KEY `idx_token_revocation_expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `user` (
  `id` int NOT NULL AUTO_INCREMENT,
  `username` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `auth_key` varchar(32) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `password_hash` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `password_reset_token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `email` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `status` smallint NOT NULL DEFAULT '10',
  `created_at` int DEFAULT NULL,
  `updated_at` int DEFAULT NULL,
  `verification_token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `access_token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `wx_openid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `nickname` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `email_verified_at` int DEFAULT NULL COMMENT '邮箱验证时间戳',
  PRIMARY KEY (`id`),
  UNIQUE KEY `email` (`email`),
  UNIQUE KEY `username` (`username`),
  UNIQUE KEY `password_reset_token` (`password_reset_token`),
  KEY `user-wx_openid` (`wx_openid`),
  KEY `idx-user-email_verified_at` (`email_verified_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `version` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `number` int NOT NULL,
  `created_at` datetime NOT NULL,
  `info` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `number` (`number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `vp_key_value` (
  `id` int NOT NULL AUTO_INCREMENT,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `value` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `vp_map` (
  `id` int NOT NULL AUTO_INCREMENT,
  `page` int NOT NULL,
  `info` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `page` (`page`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `vp_token` (
  `id` int NOT NULL AUTO_INCREMENT,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `key` (`key`),
  UNIQUE KEY `token` (`token`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `organization` (
  `id` int NOT NULL AUTO_INCREMENT,
  `title` varchar(255) NOT NULL,
  `name` varchar(64) NOT NULL,
  `created_at` int NOT NULL,
  `updated_at` int NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `ux-organization-name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `apple_id` (
  `id` int NOT NULL AUTO_INCREMENT,
  `apple_id` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `email` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `first_name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `last_name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `user_id` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `apple_id` (`apple_id`),
  KEY `idx-apple_id-user_id` (`user_id`),
  CONSTRAINT `fk-apple_id-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `auth_item` (
  `name` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `type` smallint NOT NULL,
  `description` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `rule_name` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `data` blob,
  `created_at` int DEFAULT NULL,
  `updated_at` int DEFAULT NULL,
  PRIMARY KEY (`name`),
  KEY `rule_name` (`rule_name`),
  KEY `idx-auth_item-type` (`type`),
  CONSTRAINT `auth_item_ibfk_1` FOREIGN KEY (`rule_name`) REFERENCES `auth_rule` (`name`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `device` (
  `id` int NOT NULL AUTO_INCREMENT,
  `type` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `owner_id` int DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `setup` json DEFAULT NULL,
  `active` tinyint(1) DEFAULT '0',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  KEY `idx-device-owner_id` (`owner_id`),
  CONSTRAINT `fk-device-owner_id` FOREIGN KEY (`owner_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `file` (
  `id` int NOT NULL AUTO_INCREMENT,
  `md5` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `type` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `url` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `user_id` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `filename` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `size` int DEFAULT NULL,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL DEFAULT 'nokey',
  PRIMARY KEY (`id`),
  KEY `idx-file-user_id` (`user_id`),
  KEY `idx-file-md5` (`md5`),
  KEY `idx-file-url` (`url`),
  KEY `idx-file-filename` (`filename`),
  KEY `idx-file-key` (`key`),
  CONSTRAINT `fk-file-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `invitation_record` (
  `id` int NOT NULL AUTO_INCREMENT,
  `invite_code` varchar(64) NOT NULL COMMENT '邀请码',
  `inviter_id` int NOT NULL COMMENT '邀请人ID',
  `invitee_id` int NOT NULL COMMENT '被邀请人ID',
  `created_at` int NOT NULL COMMENT '注册时间',
  PRIMARY KEY (`id`),
  KEY `fk_invitation_record_inviter` (`inviter_id`),
  KEY `fk_invitation_record_invitee` (`invitee_id`),
  KEY `idx_invitation_record_invite_code` (`invite_code`),
  CONSTRAINT `fk_invitation_record_invitee` FOREIGN KEY (`invitee_id`) REFERENCES `user` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_invitation_record_inviter` FOREIGN KEY (`inviter_id`) REFERENCES `user` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `message` (
  `id` int NOT NULL,
  `language` varchar(16) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `translation` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`,`language`),
  CONSTRAINT `fk_message_source` FOREIGN KEY (`id`) REFERENCES `source_message` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `user_linked` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `key` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `created_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-user_linked-user_id` (`user_id`),
  CONSTRAINT `fk-user_linked-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `wechat` (
  `id` int NOT NULL AUTO_INCREMENT,
  `openid` varchar(255) NOT NULL,
  `user_id` int DEFAULT NULL,
  `created_at` datetime DEFAULT NULL,
  `token` varchar(255) DEFAULT NULL,
  `updated_at` datetime DEFAULT NULL,
  `unionid` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `openid` (`openid`),
  UNIQUE KEY `token` (`token`),
  UNIQUE KEY `unionid` (`unionid`),
  KEY `idx-wechat-user_id` (`user_id`),
  CONSTRAINT `fk-wechat-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `wx` (
  `id` int NOT NULL AUTO_INCREMENT,
  `wx_openid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `token` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `user_id` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx-wx-user_id` (`user_id`),
  KEY `idx-wx-token` (`token`),
  KEY `idx-wx-wx_openid` (`wx_openid`),
  CONSTRAINT `fk-wx-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `user_organization` (
  `user_id` int NOT NULL,
  `organization_id` int NOT NULL,
  PRIMARY KEY (`user_id`,`organization_id`),
  KEY `idx-user_organization-organization_id` (`organization_id`),
  CONSTRAINT `fk-user_organization-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk-user_organization-organization_id` FOREIGN KEY (`organization_id`) REFERENCES `organization` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `device_sn` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int DEFAULT NULL,
  `original_user_id` int DEFAULT NULL,
  `device_uuid` varchar(255) DEFAULT NULL,
  `sn_hash` varchar(64) NOT NULL,
  `sn_ciphertext` text NOT NULL,
  `key_id` varchar(64) NOT NULL,
  `sn_tail` varchar(4) NOT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT 1,
  `created_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `activated_at` datetime DEFAULT NULL,
  `last_login_at` datetime DEFAULT NULL,
  `remark` varchar(500) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_device_sn_hash` (`sn_hash`),
  UNIQUE KEY `uq_device_sn_uuid` (`device_uuid`),
  KEY `idx_device_sn_user` (`user_id`),
  KEY `idx_device_sn_tail` (`sn_tail`),
  CONSTRAINT `fk_device_sn_user_retained` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_device_sn_creator` FOREIGN KEY (`created_by`) REFERENCES `user` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `auth_assignment` (
  `item_name` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `user_id` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `created_at` int DEFAULT NULL,
  PRIMARY KEY (`item_name`,`user_id`),
  KEY `idx-auth_assignment-user_id` (`user_id`),
  CONSTRAINT `auth_assignment_ibfk_1` FOREIGN KEY (`item_name`) REFERENCES `auth_item` (`name`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `auth_item_child` (
  `parent` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `child` varchar(64) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  PRIMARY KEY (`parent`,`child`),
  KEY `child` (`child`),
  CONSTRAINT `auth_item_child_ibfk_1` FOREIGN KEY (`parent`) REFERENCES `auth_item` (`name`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `auth_item_child_ibfk_2` FOREIGN KEY (`child`) REFERENCES `auth_item` (`name`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `edu_school` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `image_id` int DEFAULT NULL,
  `info` json DEFAULT NULL,
  `principal` int DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-edu_school-image_id` (`image_id`),
  KEY `idx-edu_school-principal` (`principal`),
  CONSTRAINT `fk-edu_school-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-edu_school-principal` FOREIGN KEY (`principal`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `group` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) DEFAULT NULL COMMENT 'Group Name',
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `image_id` int DEFAULT NULL,
  `user_id` int NOT NULL,
  `info` json DEFAULT NULL,
  `description` varchar(255) DEFAULT NULL COMMENT 'Description',
  PRIMARY KEY (`id`),
  KEY `idx-group-image_id` (`image_id`),
  KEY `idx-group-user_id` (`user_id`),
  CONSTRAINT `fk-group-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-group-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `invitation` (
  `id` int NOT NULL AUTO_INCREMENT,
  `code` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `sender_id` int NOT NULL,
  `recipient_id` int DEFAULT NULL,
  `used` tinyint(1) DEFAULT NULL,
  `auth_item_name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `create_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `code` (`code`),
  KEY `idx-post-sender_id` (`sender_id`),
  KEY `fk-post-recipient_id` (`recipient_id`),
  KEY `idx-invitation-auth_item_name` (`auth_item_name`),
  CONSTRAINT `fk-invitation-auth_item_name` FOREIGN KEY (`auth_item_name`) REFERENCES `auth_item` (`name`) ON DELETE CASCADE,
  CONSTRAINT `fk-post-recipient_id` FOREIGN KEY (`recipient_id`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-post-sender_id` FOREIGN KEY (`sender_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `meta` (
  `id` int NOT NULL AUTO_INCREMENT,
  `author_id` int NOT NULL,
  `updater_id` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `info` json DEFAULT NULL,
  `data` json DEFAULT NULL,
  `image_id` int DEFAULT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `events` json DEFAULT NULL,
  `title` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `prefab` tinyint(1) NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  KEY `idx-meta-author_id` (`author_id`),
  KEY `idx-meta-updater_id` (`updater_id`),
  KEY `idx-meta-image_id` (`image_id`),
  CONSTRAINT `fk-meta-author_id` FOREIGN KEY (`author_id`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-meta-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-meta-updater_id` FOREIGN KEY (`updater_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `resource` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `type` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `author_id` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `file_id` int NOT NULL,
  `image_id` int DEFAULT NULL,
  `info` json DEFAULT NULL,
  `updater_id` int DEFAULT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  KEY `idx-resource-type` (`type`),
  KEY `idx-resource-author_id` (`author_id`),
  KEY `idx-resource-file_id` (`file_id`),
  KEY `idx-resource-image_id` (`image_id`),
  KEY `idx-resource-updater_id` (`updater_id`),
  CONSTRAINT `fk-resource-author_id` FOREIGN KEY (`author_id`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-resource-file_id` FOREIGN KEY (`file_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-resource-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-resource-updater_id` FOREIGN KEY (`updater_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `space` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `user_id` int NOT NULL,
  `mesh_id` int NOT NULL,
  `image_id` int DEFAULT NULL,
  `file_id` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `data` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-space-user_id` (`user_id`),
  KEY `idx-space-mesh_id` (`mesh_id`),
  KEY `idx-space-image_id` (`image_id`),
  KEY `idx-space-file_id` (`file_id`),
  CONSTRAINT `fk-space-file_id` FOREIGN KEY (`file_id`) REFERENCES `file` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk-space-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk-space-mesh_id` FOREIGN KEY (`mesh_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-space-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `user_info` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `info` json DEFAULT NULL,
  `avatar_id` int DEFAULT NULL,
  `gold` int NOT NULL DEFAULT '0',
  `points` int NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`),
  KEY `idx-user_info-user_id` (`user_id`),
  KEY `idx-user_info-avatar_id` (`avatar_id`),
  CONSTRAINT `fk-user_info-avatar_id` FOREIGN KEY (`avatar_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-user_info-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse` (
  `id` int NOT NULL AUTO_INCREMENT,
  `author_id` int NOT NULL,
  `updater_id` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `info` json DEFAULT NULL,
  `data` json DEFAULT NULL,
  `image_id` int DEFAULT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `description` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  KEY `idx-verse-author_id` (`author_id`),
  KEY `idx-verse-updater_id` (`updater_id`),
  KEY `idx-verse-image_id` (`image_id`),
  CONSTRAINT `fk-verse-author_id` FOREIGN KEY (`author_id`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse-updater_id` FOREIGN KEY (`updater_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `ai_rodin` (
  `id` int NOT NULL AUTO_INCREMENT,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `user_id` int NOT NULL,
  `generation` json DEFAULT NULL,
  `check` json DEFAULT NULL,
  `download` json DEFAULT NULL,
  `resource_id` int DEFAULT NULL,
  `query` json DEFAULT NULL,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-ai_rodin-user_id` (`user_id`),
  KEY `idx-ai_rodin-resource_id` (`resource_id`),
  CONSTRAINT `fk-ai_rodin-resource_id` FOREIGN KEY (`resource_id`) REFERENCES `resource` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-ai_rodin-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `edu_class` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `school_id` int DEFAULT NULL,
  `image_id` int DEFAULT NULL,
  `info` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-edu_class-school_id` (`school_id`),
  KEY `idx-edu_class-image_id` (`image_id`),
  CONSTRAINT `fk-edu_class-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-edu_class-school_id` FOREIGN KEY (`school_id`) REFERENCES `edu_school` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `group_user` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `group_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-group_user-user_id` (`user_id`),
  KEY `idx-group_user-group_id` (`group_id`),
  CONSTRAINT `fk-group_user-group_id` FOREIGN KEY (`group_id`) REFERENCES `group` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-group_user-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `group_verse` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `group_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-group_verse-verse_id` (`verse_id`),
  KEY `idx-group_verse-group_id` (`group_id`),
  CONSTRAINT `fk-group_verse-group_id` FOREIGN KEY (`group_id`) REFERENCES `group` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-group_verse-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `manager` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `type` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `data` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-manager-verse_id` (`verse_id`),
  CONSTRAINT `fk-manager-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `meta_code` (
  `id` int NOT NULL AUTO_INCREMENT,
  `blockly` mediumtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `meta_id` int NOT NULL,
  `code_id` int DEFAULT NULL,
  `lua` longtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `js` longtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`),
  UNIQUE KEY `meta_id` (`meta_id`),
  UNIQUE KEY `code_id` (`code_id`),
  KEY `idx-meta_code-meta_id` (`meta_id`),
  KEY `idx-meta_code-code_id` (`code_id`),
  CONSTRAINT `fk-meta_code-code_id` FOREIGN KEY (`code_id`) REFERENCES `code` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-meta_code-meta_id` FOREIGN KEY (`meta_id`) REFERENCES `meta` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `meta_resource` (
  `id` int NOT NULL AUTO_INCREMENT,
  `meta_id` int NOT NULL,
  `resource_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-meta_resource-meta_id` (`meta_id`),
  KEY `idx-meta_resource-resource_id` (`resource_id`),
  CONSTRAINT `fk-meta_resource-meta_id` FOREIGN KEY (`meta_id`) REFERENCES `meta` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-meta_resource-resource_id` FOREIGN KEY (`resource_id`) REFERENCES `resource` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `multilanguage_verse` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `language` varchar(256) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `name` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `description` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-multilanguage_verse-verse_id` (`verse_id`),
  CONSTRAINT `fk-multilanguage_verse-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `phototype` (
  `id` int NOT NULL AUTO_INCREMENT,
  `title` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `author_id` int NOT NULL,
  `data` json DEFAULT NULL,
  `schema` json DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime DEFAULT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `image_id` int DEFAULT NULL,
  `updater_id` int DEFAULT NULL,
  `resource_id` int DEFAULT NULL,
  `type` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  UNIQUE KEY `type` (`type`),
  KEY `idx-phototype-author_id` (`author_id`),
  KEY `idx-phototype-image_id` (`image_id`),
  KEY `idx-phototype-updater_id` (`updater_id`),
  KEY `idx-phototype-resource_id` (`resource_id`),
  CONSTRAINT `fk-phototype-author_id` FOREIGN KEY (`author_id`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-phototype-image_id` FOREIGN KEY (`image_id`) REFERENCES `file` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-phototype-resource_id` FOREIGN KEY (`resource_id`) REFERENCES `resource` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-phototype-updater_id` FOREIGN KEY (`updater_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `snapshot` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `code` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `data` json DEFAULT NULL,
  `metas` json DEFAULT NULL,
  `resources` json DEFAULT NULL,
  `created_at` datetime DEFAULT NULL,
  `created_by` int DEFAULT NULL,
  `managers` json DEFAULT NULL,
  `space` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-snapshot-verse_id` (`verse_id`),
  KEY `idx-snapshot-created_by` (`created_by`),
  CONSTRAINT `fk-snapshot-created_by` FOREIGN KEY (`created_by`) REFERENCES `user` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-snapshot-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_code` (
  `id` int NOT NULL AUTO_INCREMENT,
  `blockly` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `verse_id` int NOT NULL,
  `code_id` int DEFAULT NULL,
  `lua` longtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `js` longtext CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`),
  UNIQUE KEY `verse_id` (`verse_id`),
  UNIQUE KEY `code_id` (`code_id`),
  KEY `idx-verse_code-verse_id` (`verse_id`),
  KEY `idx-verse_code-code_id` (`code_id`),
  CONSTRAINT `fk-verse_code-code_id` FOREIGN KEY (`code_id`) REFERENCES `code` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse_code-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_meta` (
  `id` int NOT NULL AUTO_INCREMENT,
  `meta_id` int NOT NULL,
  `verse_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-verse_meta-meta_id` (`meta_id`),
  KEY `idx-verse_meta-verse_id` (`verse_id`),
  CONSTRAINT `fk-verse_meta-meta_id` FOREIGN KEY (`meta_id`) REFERENCES `meta` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse_meta-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_space` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `space_id` int NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx-verse_space-verse_id-unique` (`verse_id`),
  KEY `idx-verse_space-space_id` (`space_id`),
  CONSTRAINT `fk-verse_space-space_id` FOREIGN KEY (`space_id`) REFERENCES `space` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse_space-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_property` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `property_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-verse_property-verse_id` (`verse_id`),
  KEY `idx-verse_property-property_id` (`property_id`),
  CONSTRAINT `fk-verse_property-property_id` FOREIGN KEY (`property_id`) REFERENCES `property` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse_property-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_script` (
  `id` int NOT NULL AUTO_INCREMENT,
  `created_at` datetime DEFAULT NULL,
  `verse_id` int NOT NULL,
  `script` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  `title` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `uuid` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci NOT NULL,
  `workspace` text CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uuid` (`uuid`),
  KEY `idx-verse_script-verse_id` (`verse_id`),
  CONSTRAINT `fk-verse_script-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `verse_tags` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `tags_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-verse_tags-verse_id` (`verse_id`),
  KEY `idx-verse_tags-tags_id` (`tags_id`),
  CONSTRAINT `fk-verse_tags-tags_id` FOREIGN KEY (`tags_id`) REFERENCES `tags` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-verse_tags-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `vp_guide` (
  `id` int NOT NULL AUTO_INCREMENT,
  `order` int DEFAULT NULL,
  `level_id` int NOT NULL,
  `map_id` int DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `level_id` (`level_id`),
  KEY `idx-vp_guide-level_id` (`level_id`),
  KEY `idx-vp_guide-map_id` (`map_id`),
  CONSTRAINT `fk-vp_guide-level_id` FOREIGN KEY (`level_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-vp_guide-map_id` FOREIGN KEY (`map_id`) REFERENCES `vp_map` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `vp_score` (
  `id` int NOT NULL AUTO_INCREMENT,
  `verse_id` int NOT NULL,
  `player_id` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `score` int DEFAULT NULL,
  `created_at` datetime DEFAULT NULL,
  `updated_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-vp_score-verse_id` (`verse_id`),
  CONSTRAINT `fk-vp_score-verse_id` FOREIGN KEY (`verse_id`) REFERENCES `verse` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `edu_class_group` (
  `id` int NOT NULL AUTO_INCREMENT,
  `class_id` int NOT NULL,
  `group_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-edu_class_group-class_id` (`class_id`),
  KEY `idx-edu_class_group-group_id` (`group_id`),
  CONSTRAINT `fk-edu_class_group-class_id` FOREIGN KEY (`class_id`) REFERENCES `edu_class` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-edu_class_group-group_id` FOREIGN KEY (`group_id`) REFERENCES `group` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;

CREATE TABLE `edu_student` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `class_id` int NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx-edu_student-user_id-unique` (`user_id`),
  KEY `idx-edu_student-user_id` (`user_id`),
  KEY `idx-edu_student-class_id` (`class_id`),
  CONSTRAINT `fk-edu_student-class_id` FOREIGN KEY (`class_id`) REFERENCES `edu_class` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-edu_student-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `edu_teacher` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `class_id` int NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-edu_teacher-user_id` (`user_id`),
  KEY `idx-edu_teacher-class_id` (`class_id`),
  CONSTRAINT `fk-edu_teacher-class_id` FOREIGN KEY (`class_id`) REFERENCES `edu_class` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-edu_teacher-user_id` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `vp_level` (
  `id` int NOT NULL AUTO_INCREMENT,
  `player_id` int NOT NULL,
  `guide_id` int NOT NULL,
  `record` float DEFAULT NULL,
  `score` int DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx-vp_level-player_id` (`player_id`),
  KEY `idx-vp_level-guide_id` (`guide_id`),
  CONSTRAINT `fk-vp_level-guide_id` FOREIGN KEY (`guide_id`) REFERENCES `vp_guide` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk-vp_level-player_id` FOREIGN KEY (`player_id`) REFERENCES `vp_token` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_unicode_ci;

CREATE TABLE `domain` (
  `id` int NOT NULL AUTO_INCREMENT,
  `domain` varchar(255) NOT NULL,
  `title` varchar(255) DEFAULT NULL,
  `author` varchar(255) DEFAULT NULL,
  `description` varchar(255) DEFAULT NULL,
  `keywords` varchar(255) DEFAULT NULL,
  `links` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `domain` (`domain`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
