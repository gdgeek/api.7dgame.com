# 脚本

- `docker/check-env.sh` 只检查本地密钥文件和 Compose 配置。
- `docker/start-docker.sh` 执行 `make up`，不初始化数据库。
- `docker/stop-docker.sh` 执行 `make down`，保留卷。
- `ci/smoke-develop-node.sh <镜像>` 用隔离网络测试本次提交构建的主 API。
- 迁移和邮件命令见 `cd node-api && npm run console -- help`。
