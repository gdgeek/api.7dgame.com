# 开发主 API

只有 develop 的 CI 选用 docker/Release 的 develop-node 阶段。Apache 将原主 API 虚拟主机的请求转交容器内的 Node.js 24 进程。原管理站、robots.txt、Yii2 迁移命令和数据库保持原状。未设置到其他分支的自动切换。启动不会执行迁移或修改角色。

服务沿用现有 MySQL、Redis、JWT 文件挂载及 Identity 设置。入口在 docker/develop-node.mjs，Apache 覆盖代理对端地址，只有通过容器回环地址的请求才可读取该头。进程故障时容器退出，不会自动改用另一套授权逻辑。运行中的服务通过 /health 返回构建提交，容器健康探针还以 www-data 读取文件权限。切换前请核对 Identity、登录码协议、Redis 库号、角色及 SN 策略来源。不要在镜像中放入密钥。

## 本地自检

在本目录执行 npm ci --ignore-scripts 后，npm test 运行离线自检。CI 构建阶段启用 XRUGC_PROVIDERS_LOOPBACK=1，外部依赖只连接回环模拟服务。运行 npm run preflight 需要目标环境的配置，仅做只读检查。完整的同库 HTTP 对照工具位于平台仓库 backend/server-nodejs。基准应使用实际部署的 PHP 提交。

## 共享用户表的分阶段切换

`IDENTITY_SHARED_WRITE_PHASE` 未设置或为 `off` 时沿用原流程。相同阶段需要同步配置两台主 API、Identity 和保留的 PHP 管理站。

| 阶段 | 由 Identity 处理的主 API 请求 |
| --- | --- |
| `accounts` | 账号增删改、资料、人员修改与删除、校园改密、邀请创建与撤销、原生密码和邮件流程、旧会话续签时的用户更新。旧人员创建入口关闭。 |
| `access` | 含上一步，并接管角色和组织写入。用户列表及详情、邀请列表及记录、组织列表均须同时通过主 API 和 Identity 授权。 |

主 API 通过 `IDENTITY_AUTH_BASE_URL` 和 `IDENTITY_IAM_INTERNAL_API_TOKEN` 调用内部接口。旧会话撤销回调优先使用 `IDENTITY_ACCOUNT_INTERNAL_TOKEN`，其次使用 `IDENTITY_INTERNAL_API_TOKEN`。仅在确认开发环境的回调和 IAM 共用凭据时，可显式设置 `IDENTITY_SHARED_REVOKE_USE_IAM_TOKEN=true`，允许前两项均为空时复用 `IDENTITY_IAM_INTERNAL_API_TOKEN`。此选项默认关闭，仅限共享阶段的旧会话撤销和另行开启的邮件投递回调。共享阶段缺少可用回调凭据会阻止启动。

已有独立邮件 webhook 时保持原设置。无 webhook 时，可在两端显式开启 `IDENTITY_SHARED_MAIL_RELAY_ENABLED=true`。Identity 向已启用的会话撤销回调所在主机发送验证码投递请求，固定路径为 `/v1/internal-identity/send-code-email`。主 API 只负责使用内置模板和现有 SMTP 发送。验证码生成、冷却和消费由 Identity 负责。开发验收使用隔离收件器或模拟传输，避免对外发送。

切换前须核对跨节点 JWT 公钥、签发方及受众，Identity 的原生邮件投递、会话撤销回调、操作记录表和邀请 Redis 库。若两节点请求主机名不同，可显式配置 `IDENTITY_SHARED_JWT_ISSUER`、`IDENTITY_SHARED_JWT_AUDIENCE` 与 Identity 对齐。这两项只作用于共享阶段中新签发的主 API JWT。旧令牌声明不匹配时需要续签或重新登录。

共享写入和原生账号流程采用 `IDENTITY_SHARED_WRITE_TIMEOUT_MS`，默认 60000 毫秒。超时或服务异常不会触发本地重写。客户端应为一次操作保留同一个 `Idempotency-Key`。遇到 `SESSION_REVOCATION_PENDING` 时先恢复回调，再用相同内容和键补办撤销。收到 `ALREADY_APPLIED` 后刷新数据核对。邀请列表与记录仍读取原 SQL 和 Redis，公开邀请注册保持关闭。

回退前先暂停相关写入，核对未完成的操作和会话撤销，再同步回退两节点、管理站和 Identity 的阶段开关与对应版本。已提交的数据不会随开关回退。关闭停用校验前应确认旧入口能拦截已停用账号。

## 验收与回退

通过两台直连开发 API 的健康、原会话续签、登录、登录码兑换和拒绝访问用例后再确认发布。SN 管理权限缺少策略时必须拒绝访问。关闭的功能返回明确拒绝，旧版人员创建默认关闭，跨归属空间绑定继续拒绝。登录和授权依然使用配置中的 Identity 服务与原权限表。

开发镜像异常时，将受影响节点的 backend_develop/api-d 固定到发布前记录的可回拉镜像摘要，暂停该服务的 Watchtower 更新。只恢复受影响的服务。检查两台节点运行版本、登录、续签和相邻服务，待修复后再恢复订阅。不要清空 Redis、轮换密钥或重建数据库。
