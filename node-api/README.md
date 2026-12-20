# 开发主 API

只有 develop 的 CI 选用 docker/Release 的 develop-node 阶段。Apache 将原主 API 虚拟主机的请求转交容器内的 Node.js 24 进程。原管理站、robots.txt、Yii2 迁移命令和数据库保持原状。未设置到其他分支的自动切换。启动不会执行迁移或修改角色。

服务沿用现有 MySQL、Redis、JWT 文件挂载及 Identity 设置。入口在 docker/develop-node.mjs，Apache 覆盖代理对端地址，只有通过容器回环地址的请求才可读取该头。进程故障时容器退出，不会自动改用另一套授权逻辑。运行中的服务通过 /health 返回构建提交，容器健康探针还以 www-data 读取文件权限。切换前请核对 Identity、登录码协议、Redis 库号、角色及 SN 策略来源。不要在镜像中放入密钥。

## 本地自检

在本目录执行 npm ci --ignore-scripts 后，npm test 运行离线自检。CI 构建阶段启用 XRUGC_PROVIDERS_LOOPBACK=1，外部依赖只连接回环模拟服务。运行 npm run preflight 需要目标环境的配置，仅做只读检查。完整的同库 HTTP 对照工具位于平台仓库 backend/server-nodejs。基准应使用实际部署的 PHP 提交。

## 验收与回退

通过两台直连开发 API 的健康、原会话续签、登录、登录码兑换和拒绝访问用例后再确认发布。SN 管理权限缺少策略时必须拒绝访问。关闭的功能返回明确拒绝，旧版人员创建默认关闭，跨归属空间绑定继续拒绝。登录和授权依然使用配置中的 Identity 服务与原权限表。

开发镜像异常时，将受影响节点的 backend_develop/api-d 固定到发布前记录的可回拉镜像摘要，暂停该服务的 Watchtower 更新。只恢复受影响的服务。检查两台节点运行版本、登录、续签和相邻服务，待修复后再恢复订阅。不要清空 Redis、轮换密钥或重建数据库。
