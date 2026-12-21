# 主 API 开发约定

- 项目入口在 `node-api/src/index.js`。路由清单、HTTP 入口、授权策略分别位于 `routes.json`、`app.js`、`access.js`。修改接口需要同时核对授权、方法、OpenAPI 说明与回归测试。
- 遵循现有 Node 24 ES modules 风格，使用两个空格、具名导入和内建测试框架。在 `node-api` 下执行 `npm ci --ignore-scripts`，仓库根目录 `make test`。需要 MySQL 时使用 `make test-db` 的一次性容器。
- 共享用户写入与授权变更需测试主 API 及 Identity 两端，覆盖拒权、旧会话、重复请求、撤销和故障。禁止绕过权限或在上游失败时切换写入方。
- SQL 基线和升级规则见 `node-api/DATABASE.md`。服务启动不执行迁移。凭据、密钥和真实用户数据不可提交。保持默认禁用的专项功能及其安全检查。
- 提交用 `fix:`、`feat:` 或 `refactor:` 等明确描述行为。PR 写明范围、数据影响、测试和回退方式。开发部署与验收遵循平台仓库说明，按用户指定的环境范围执行。
