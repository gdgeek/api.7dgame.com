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

## Node.js 24 兼容约定

- 作者接口由主 API 的 JWT 和路由授权统一校验。13 条权限使用 `@restful/v1/experience-space/` 前缀，通过「基础操作」继承。管理员只能管理自己的文旅空间。作者可以引用本人、公开、协作组可见的已发布场景。具备 manager 或 admin 角色时也可引用同组织作者的已发布场景。
- 旧版离线客户端仅当原稿没有标定且请求未携带 `revision` 和 `slamMaps` 时可直接覆盖草稿。新版始终传入修订号。更新省略 `slamMaps` 时保留已有标定。扫描包变化后应先移除旧标定、保存，再重新关联。
- Unity 离线导出使用 `schemaVersion: 1` 和 `maxActiveScenes: 1`，按草稿顺序输出点位及其 `programmeId`。设备只获取当前发布的版本与引用到的标定区域。版本号从 1 开始，在同一空间内单调递增。下架不撤销凭据。
- 多快照场景与 Node 主 API 的 `currentSnapshot` 一致，取最大快照 ID。旧 PHP 实现取最小 ID。若历史版本指向不同编号，设备读取和回滚返回 422。核对当前场景后重新发布草稿。
- 支持旧库中被 JSON 字符串再次包裹的点位数组和 Immersal 元数据。设备凭据仍为 32 字节随机值的小写十六进制表示，数据库只存 SHA-256 摘要。业务表和设备请求头沿用原有名称。

## 升级和验证

按[主库升级说明](../node-api/DATABASE.md#文旅空间)检查数据库状态。应用启动不建表。完成数据库准备后，请用两个账号验证空间隔离，再用旧修订号尝试保存并确认返回 409。用一份包含标定点的草稿验证发布、下载、轮换凭据、回滚和下架。只有新的凭据可读取发布内容，下架后有效凭据返回 410。

在 `node-api` 目录运行以下命令。第二条仅使用本地已有的 MySQL 8.4 镜像，自动创建并清理隔离容器。

```sh
node --test test/experience-spaces.test.js
XRUGC_SCHEMA_DOCKER_TEST=1 node --test test/schema.test.js
```
