CREATE TABLE `experience_space` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `name` varchar(120) NOT NULL,
  `points` json NOT NULL,
  `point_count` smallint NOT NULL,
  `updated_at` int NOT NULL,
  `revision` int NOT NULL DEFAULT 1,
  `published_version` int DEFAULT NULL,
  `device_token_hash` varchar(64) DEFAULT NULL,
  `slam_maps` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx-experience_space-owner-updated` (`user_id`,`updated_at`,`id`),
  CONSTRAINT `fk_experience_space_owner` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `experience_space_version` (
  `space_id` int NOT NULL,
  `version` int NOT NULL,
  `revision` int NOT NULL,
  `name` varchar(120) NOT NULL,
  `point_count` smallint NOT NULL,
  `manifest` json NOT NULL,
  `asset_hashes` json NOT NULL,
  `published_at` int NOT NULL,
  PRIMARY KEY (`space_id`,`version`),
  CONSTRAINT `fk_experience_space_version_space` FOREIGN KEY (`space_id`) REFERENCES `experience_space` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
