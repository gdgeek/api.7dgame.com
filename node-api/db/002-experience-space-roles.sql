INSERT INTO `auth_item` (`name`,`type`,`description`,`created_at`,`updated_at`) VALUES
  ('@restful/v1/experience-space/index',2,'@restful/v1/experience-space/index',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/create',2,'@restful/v1/experience-space/create',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/published-scenes',2,'@restful/v1/experience-space/published-scenes',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/view',2,'@restful/v1/experience-space/view',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/update',2,'@restful/v1/experience-space/update',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/manifest',2,'@restful/v1/experience-space/manifest',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/publish',2,'@restful/v1/experience-space/publish',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/versions',2,'@restful/v1/experience-space/versions',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/rollback',2,'@restful/v1/experience-space/rollback',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/unpublish',2,'@restful/v1/experience-space/unpublish',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/credential',2,'@restful/v1/experience-space/credential',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/revoke-credential',2,'@restful/v1/experience-space/revoke-credential',UNIX_TIMESTAMP(),UNIX_TIMESTAMP()),
  ('@restful/v1/experience-space/delete',2,'@restful/v1/experience-space/delete',UNIX_TIMESTAMP(),UNIX_TIMESTAMP());

INSERT INTO `auth_item_child` (`parent`,`child`) VALUES
  ('基础操作','@restful/v1/experience-space/index'),
  ('基础操作','@restful/v1/experience-space/create'),
  ('基础操作','@restful/v1/experience-space/published-scenes'),
  ('基础操作','@restful/v1/experience-space/view'),
  ('基础操作','@restful/v1/experience-space/update'),
  ('基础操作','@restful/v1/experience-space/manifest'),
  ('基础操作','@restful/v1/experience-space/publish'),
  ('基础操作','@restful/v1/experience-space/versions'),
  ('基础操作','@restful/v1/experience-space/rollback'),
  ('基础操作','@restful/v1/experience-space/unpublish'),
  ('基础操作','@restful/v1/experience-space/credential'),
  ('基础操作','@restful/v1/experience-space/revoke-credential'),
  ('基础操作','@restful/v1/experience-space/delete');
