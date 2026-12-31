# XRUGC 主 API

服务运行于 Node.js 24，使用 MySQL 和 Redis。HTTP 入口在 [node-api/src/index.js](node-api/src/index.js)，路由清单在 [routes.json](node-api/src/routes.json)。容器直接监听 80。用户、角色和组织的分工见[共享写入说明](node-api/README.md)。设备兼容服务 A1 独立部署。

## 本地测试

```sh
cd node-api
npm ci --ignore-scripts
XRUGC_PROVIDERS_LOOPBACK=1 npm test
cd ..
make test-db
```

最后一条命令会拉取 MySQL 8.4，创建独立临时数据库并在测试后清理。Redis 会话并发用例需要独立空实例，设置 `TEST_IDENTITY_REDIS=1` 和 `TEST_IDENTITY_REDIS_PORT`，只连接本机回环地址的 DB 12。

## 启动独立本地环境

此处 Compose 创建本地专用的 MySQL、Redis、API。要联调 Identity、前端和插件，请使用平台仓库的 `driver`。

1. 将 `.env.docker.example` 复制为 `.env.docker`，为本机数据库设置两个不同的随机密码。
2. 在 `jwt_keys` 放入本地专用 P-256 密钥对 `jwt-key.pem` 和 `jwt-key-pub.pem`，以只读方式提供给 UID 33。密钥、数据库密码和令牌禁止提交。
3. 运行 `make up`，查看 `make db-status`。仅对刚创建、状态为 `empty` 的本地库执行 `make db-init DB=xrugc_local`，再执行 `make db-verify`。初始化不会创建示例用户。
4. 检查 [健康接口](http://127.0.0.1:8081/health)。`runtime` 为 `nodejs`，`gitCommit` 应等于镜像构建提交。依赖异常时返回 503。运行 `make logs-api` 查看日志，`make down` 关闭服务并保留卷。

已有共享业务库沿用原有结构和数据。应用启动没有迁移步骤。请先阅读[数据库命令说明](node-api/DATABASE.md)，不要对现有业务库使用空库初始化。旧版会话、权限名称、兼容字段和数据格式由 Node 读取，无需运行旧框架。

## 入口与版本

- [文旅空间 API](docs/experience-space.md)提供草稿、Unity 配置、SLAM 标定、发布历史与设备只读访问。启用前按[主库说明](node-api/DATABASE.md#文旅空间)核对两张业务表和作者权限。
- 主站和插件继续请求原业务 API。旧管理站域名返回 410，微信支付、支付通知不提供服务。微信登录、扫码与账号绑定保持原有配置和授权条件。
- 旧版入口、运维文档与历史迁移可在提交 `8f479885` 查阅。下线的管理站页面不再提供替代写入通道。
- [容器构建和自检](docker/README.md)与 [CI](.github/workflows/ci.yml) 使用同一镜像。开发推送仅更新 develop 标签。发布需按平台仓库约定单独进行。
- CI 保留专项数据库校验和默认关闭的控制接口测试。Task 5.1 的协调器不得在缺少专项验收时开启。
