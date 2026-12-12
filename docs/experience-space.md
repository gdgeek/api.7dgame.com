# 文旅空间 API

Web 作者接口使用现有 JWT 和 RBAC，路径前缀为 `/v1/experience-spaces`，按当前用户隔离。设备持有每个空间独立的只读凭据。设备无需持有作者的登录信息。

## 草稿和标定

`POST /` 创建草稿，`GET /{id}` 读取草稿，`PUT /{id}` 更新。提交 `name`、按优先顺序排列的 `points` 和 `slamMaps`。更新同时提交读取到的整数 `revision`，过期返回 409。每次保存递增草稿版号。列表和详情还提供 `publishedVersion`、`publishedRevision`、`hasCredential`。旧版无标定草稿仍可保存和通过 `GET /{id}/manifest` 下载离线配置。

`GET /published-scenes` 返回可用的已发布场景。SLAM 资产来自 `GET /v1/spaces?expand=image,mesh,file`，现有绑定可通过 `GET /v1/plugin-ar-slam-localization/bindings?verseIds=...` 查询。文旅空间引用扫描包，原场景绑定仍由 SLAM 插件管理。

`slamMaps` 每项包含以下字段。

- `slamSpaceId` 为本人已有 Immersal 扫描包的主键，`regionId` 为 Rokid 地图标识。
- `mapSha256` 为地图中解压后定位文件的 SHA-256 小写十六进制值。Rokid 在设备端校验实际地图，服务器核对扫描模型、定位文件的标识和散列。
- `anchors` 中每项包含单字符 `pointId`、三维 `position`（米）和 Unity 顺序的单位四元数 `rotation`（x、y、z、w）。触发器按 `regionId` 和 `pointId` 选择锚点。场景位置、朝向和活动区均相对触发锚点。

## 发布和设备读取

- `POST /{id}/publish` 提交 `{"revision":1}`，校验当前保存版本、场景可见性、标定和绑定。通过后事务性创建发布记录并切换活动版本，返回详情。相同草稿也可重新发布，供设备刷新同编号作品缓存。
- `GET /{id}/versions?page=1&per-page=20` 按发布版本倒序返回 `total` 和 `items`。每项包含 `version`、`revision`、`name`、`pointCount`、`publishedAt`。
- `POST /{id}/rollback` 提交 `{"version":1}`，复查历史配置后以新版本号重新发布，保留编辑中的草稿。恢复范围包括点位、规则、标定和作品引用。作品内容由对应的场景发布流程管理。
- `POST /{id}/unpublish` 将空间下架，`DELETE /{id}` 删除已下架空间及其发布历史。
- `POST /{id}/credential` 生成或轮换读取凭据，一次返回 `{"token":"…"}`。服务器只保存散列。使用 `DELETE /{id}/credential` 撤销。
- 设备通过 HTTPS 请求 `GET /{id}/runtime`，在 `X-Space-Token` 请求头中提供凭据。响应为 Unity v1 初始化配置，增加整数 `version` 和已引用区域的 `slamMaps`。每次读取复核场景权限、发布编号和扫描资产。凭据无效返回 401，下架返回 410，引用失效返回 422。设备收到这些响应应停止使用该空间缓存。

## 测试环境迁移

在 API 容器的 `advanced` 目录执行，仅选择两份空间迁移。迁移记录由 Yii 管理，已应用的迁移自动跳过。

```sh
space_migrations=$(mktemp -d)
cp console/migrations/m261212_031100_create_experience_space.php console/migrations/m261213_013000_publish_experience_space.php "$space_migrations/"
php yii migrate/up --migrationPath="$space_migrations" --interactive=0
```
