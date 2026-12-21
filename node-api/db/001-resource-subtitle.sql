CREATE TABLE `resource_subtitle` (
  `media_resource_id` int NOT NULL,
  `subtitle_resource_id` int NOT NULL,
  PRIMARY KEY (`media_resource_id`),
  KEY `fk_resource_subtitle_asset` (`subtitle_resource_id`),
  CONSTRAINT `fk_resource_subtitle_media` FOREIGN KEY (`media_resource_id`) REFERENCES `resource` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_resource_subtitle_asset` FOREIGN KEY (`subtitle_resource_id`) REFERENCES `resource` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;
