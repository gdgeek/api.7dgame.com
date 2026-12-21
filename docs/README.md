> 当前 Node.js 入口见[主 API 说明](../README.md)，数据库以[运维说明](../node-api/DATABASE.md)为准。以下文档保留旧版设计和历史验收记录，旧框架的部署与迁移命令已停用。

# 项目文档

## 目录结构

```
docs/
├── api/                    # API 相关文档
│   ├── API_HEALTH_VERSION.md
│   ├── HEALTH_CHECK.md
│   ├── OPENAPI_CONTROLLERS_STATUS.md
│   ├── SWAGGER_CONFIG.md
│   ├── SWAGGER_DEPLOYMENT.md
│   ├── SYSTEM_UPGRADE_API.md
│   └── JSON_FIELD_DESIGN_DECISION.md
├── docker/                 # Docker 和 CI/CD 相关
├── email/                  # 邮件功能文档
├── security/               # 安全相关文档
├── sessions/               # 历史会话和任务记录
├── QUICK_REFERENCE.md      # 快速参考
└── README.md               # 本文件
```

## 快速入口

- [快速参考](QUICK_REFERENCE.md)
- [API 健康检查](HEALTH_CHECK.md)
- [Docker 快速开始](docker/DOCKER_QUICK_START.md)
- [邮件功能指南](email/EMAIL_FUNCTIONALITY_GUIDE.md)
- [安全最佳实践](security/SECURITY_BEST_PRACTICES.md)
- [JWT 密钥管理](security/JWT_KEY_MANAGEMENT_GUIDE.md)
