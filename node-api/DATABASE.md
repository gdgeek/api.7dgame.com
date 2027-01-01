# 主 API 的 MySQL 运维

使用 Node.js 24 和 MySQL 8.4。在仓库的 `node-api` 目录或镜像工作目录执行命令。应用启动不建表、不升级、不改角色。初始化只面向已预建且为空的独立主库。插件库、Identity 的独立库与 A1 不属于这套基线。

## 首次安装

由数据库管理员先创建一个空的 utf8mb4 库。通过环境注入 `MYSQL_HOST`、`MYSQL_PORT`、`MYSQL_DB`、`MYSQL_USERNAME`、`MYSQL_PASSWORD`。跨主机连接沿用主 API 的连接配置。需要固定 MySQL 服务端公钥时，将只读文件路径传给 `MYSQL_SERVER_PUBLIC_KEY`。不要在命令行传密码。安装用户须能查看目标库全部对象，并能在该库建表、建索引、建立外键和读写数据。运行时账号无需 DDL 权限。

以下以专用的 `xrugc_ci` 空库为例。写命令的确认值必须与显式配置的库名以及实际选中的库名一致。

```sh
export MYSQL_DB=xrugc_ci
node src/console/index.js db/status
node src/console/index.js db/init --confirm=xrugc_ci
node src/console/index.js db/verify
```

同名 npm 脚本为 `npm run db:status`、`npm run db:init -- --confirm=xrugc_ci`、`npm run db:verify` 和 `npm run db:upgrade -- --confirm=xrugc_ci`。CI 需要解析 JSON 时优先使用上面的 Node 命令。失败的进程返回非零退出码。

- `db/baseline.sql` 以平台 `driver/db-schema.sql` 主库段为起点，按外键顺序建表。去掉旧自增水位、跨库语句和插件配置，补齐组织、用户组织关系、设备 SN 撤销保留、快照空间字段以及主 API 仍会读的空域名表。
- `db/roles.sql` 从旧种子的授权关系中筛选仍在用的规则和路由，补齐用户管理、组织与 SN 权限，仅写入规则、角色及权限定义和继承关系。保留 Node 与 Identity 识别的对象规则类标识。仅 root 有全局路由通配，命名权限单独授予。不会创建用户、指定首个用户为管理员、写入任何账号授权、生成密码或导入历史迁移记录。首次管理员应经受控的账号开通与授权流程建立。
- 建库命令调用原有 WebMCP 的 P1、P2 和 authoring 三项迁移，并应用 `001-resource-subtitle` 和 `002-experience-space`。当前完整初始化共 74 张表，不含 Task51。不要单独导入文件或再运行旧的 SQL dump。

## 升级和异常处理

`db/status` 和 `db/verify` 只读。状态仅描述安装记录，验收还应运行验证。验证检查当前版本、InnoDB 表、列名、唯一键、关键角色及继承、活动规则支持、WebMCP 专项结构与设备撤销外键。它不代替应用的 `npm run preflight` 和业务验收。

| 状态 | 操作 |
| --- | --- |
| `empty` | 仅此状态可使用 `db/init`。再次初始化会拒绝执行。 |
| `current` | 执行 `db/verify`。此状态下升级只复核，新增版本数为零。 |
| `pending` | 核对待应用的 SQL，完成备份和副本演练，在维护窗口单进程运行 `node src/console/index.js db/upgrade --confirm=xrugc_ci`，随后运行 `db/verify`。 |
| `unmanaged` | 库非空且没有 Node 版本记录。旧库继续用 `npm run preflight` 和专项检查，先在副本复核差异并单独评审迁移方案。禁止套用空库基线或伪造版本。 |
| `diverged` | 版本顺序、时间戳或校验和有异常。停止升级，核对原发布包、历史和备份。 |

MySQL 的 DDL 会独立提交。写命令只创建新表，不覆盖已有同名对象。中断后可能已部分落表。检查现场并从备份恢复，或在另一个空库重试。程序不自动清理、补写失败版本或回退数据。

每步验证通过才会在 `migration` 中记录以 `node:` 开头的版本与 SQL 校验和。已发布 SQL 保持不变。通用升级接受新增表和配套的 RBAC 定义，在 `src/console/schema.js` 的 `upgrades` 末尾按递增序号登记 SQL 文件，并同步调整镜像白名单与测试。改列、数据回填和角色策略变更需要专项评审。

## 文旅空间

`002-experience-space` 包含 [两张业务表](db/002-experience-space.sql) 和 [13 项作者权限](db/002-experience-space-roles.sql)。权限随「基础操作」继承，不新增账号或用户角色。发布记录随空间删除，空间随所属用户删除。原有扫描包表 `space` 和场景绑定表 `verse_space` 保持不变。

- 从 Node 001 升级时，先确认 `db/status` 显示 `pending`，核对两张表和同名权限均不存在。备份并在副本演练后执行上面的 `db/upgrade` 和 `db/verify`。迁移账号需能向 `auth_item` 与 `auth_item_child` 写入定义。普通服务账号无需这些额外权限。
- 对 `unmanaged` 共享库，先核对 `user.id`、InnoDB 外键、基础操作授权和旧 Yii 两次空间迁移的落库状态。已有完整表和权限时直接复用。缺失时仅在副本上评审上述两份增量 SQL，按实际差异单独安排变更。只有第一版草稿表的库还需专项补列，不能直接重放建表 SQL。不要执行 `db/init` 或手填 Node 版本号。
- `npm run preflight` 在缺表时报告 `EXPERIENCE_SPACE_SCHEMA`。上线验收见[空间 API](../docs/experience-space.md)。应用回退保留业务表、历史和授权记录。回退前的 Node 版本无法识别 002 记录，不要用旧版 CLI 继续升级或删除迁移记录。

## 开发库的 SLAM 绑定与管理员路由

仅对 `bujiaban_development` 使用一次专项补齐。命令同时检查配置库名和事务选中的库名。服务启动、通用初始化和通用升级不会运行这项补齐。两个开发节点共用主库，先在两端查看计划，在一端执行一次写入，最后在两端验证。

```sh
node src/console/index.js db/dev-rbac/plan
node src/console/index.js db/dev-rbac/up --confirm=bujiaban_development
node src/console/index.js db/dev-rbac/verify
```

计划和验证只读。执行前保存计划中的缺失定义、父子关系和原绑定规则。确认范围为以下两组精确路由。

- 普通用户通过“基础操作”继承 SLAM 查询、创建和解除绑定。已有“绑定权限”无规则时沿用该路径。若其绑定了仅支持 `verse-space` 的 BindingRule，则直接挂在“基础操作”下。旧规则不变。SLAM 处理器继续检查扫描包归属、场景编辑权及解绑归属。
- `admin` 补齐 5 条组织和 11 条用户管理路由。原有 11 条具名授权须已生效。角色等级、目标账号限制和 Identity 复核保持不变。此命令不授予通配权限，不更改任何账号或角色分配。

写入在同一事务内补缺并复核。遇到冲突时停止并回滚。重复执行应为零新增。验证后分别用 `user` 与不含 root 的 `admin,user` 从两台主 API 验收本人解绑、跨账号拒绝及管理列表权限。应用回退不会撤销已提交的授权。如需撤销，先比对变更前计划和现状，逐条核对本次新增关系与定义的后续引用，只撤回本次新增且未被复用的条目。

## 昵称列专项检查和转换

旧版主库的 `user.nickname` 使用 `utf8mb3`，无法保存部分汉字和表情。需要支持这些昵称的环境可单独升级这一列。服务启动、`db/init` 和 `db/upgrade` 均不执行此操作。新建库也要单独检查。

1. 明确设置目标 `MYSQL_DB`。运行只读的 `node src/console/index.js db/nickname/plan`。返回 `current` 表示该列已支持 `utf8mb4`，原排序规则和索引不变。返回 `pending` 表示符合本次转换条件。
2. 在副本上复核表结构、现有数据、备份恢复方案及耗时，完成专项评审。在维护窗口暂停写入和并行 DDL，确认有足够的重建空间。MySQL 可能重建表并持有锁，DDL 会独立提交。
3. 仅在已核准的目标库运行 `node src/console/index.js db/nickname/up --confirm=xrugc_ci`，将示例名替换成实际库名。它只转换原始无索引的可空 `VARCHAR(255)` 昵称列，使用 `utf8mb4_unicode_ci`，保留账号、用户名、邮箱、唯一键和迁移记录。遇到非标准旧列定义或检查约束时停下单独核对。
4. 运行只读的 `node src/console/index.js db/nickname/verify`，再复测用户资料写入和管理列表。重复执行升级不会重复改列。若验收失败，先保持停写并核对备份。直接改回三字节字符集可能丢失新昵称。

## 删除账号前核对其他用户的关联

在目标主库用只读账号执行 `node src/console/index.js db/account-deletion/plan --id=42`，将示例替换成待核对的账号 ID。显式设置 `MYSQL_DB`。账号需要能读取相关表及其外键定义。命令在同一事务快照内统计已知关联，不发出删除请求或撤销会话。找不到账号、缺少必需外键或无法确定学校负责人字段时会报错。

`ownedFiles` 表示账号的文件数量，`fileOwnerRule` 是这些文件与账号之间的实际删除规则。`references` 按字段列出非零的关联数量与处理方式。检查覆盖 12 处文件引用、其他作者作品中的 4 处最后更新人、他人场景的快照创建者和学校负责人。学校、班级按共享记录统计。其他有明确归属的作品、群组、空间和资料排除本人记录。

| 结果 | 含义 |
| --- | --- |
| `cascade` | 数据库外键会继续删除关联记录。主 API 和 Identity 会阻止因最后编辑者或快照发布者导致的跨作者误删，返回 HTTP 409。其他关系需要分别核对。 |
| `set-null` | 外键只清空相应字段。 |
| `clear-avatar` | 主 API 和 Identity 会在删除事务中先解除其他用户的头像引用。 |
| `restrict` | 引用可能阻止删除。 |
| `file-retained` | 文件所属账号的外键不执行级联。结合 `fileOwnerRule` 核对文件会保留还是操作会被阻止。 |

计划反映外键的行为。对学校负责人，主 API 和 Identity 检查 `edu_school.principal` 和 `edu_school.principal_id`。实际规则为 `CASCADE`、`RESTRICT` 或 `NO ACTION` 且账号仍在任时，删除账号返回 HTTP 409。先移交职务或通过学校更新接口显式将 `principal_id` 设为 `null`。规则为 `SET NULL` 时由数据库解除职务。检查不会修改外键。

同一条业务记录可涉及多个字段，不能把数量相加当成删除总数。检查没有递归统计下游成员、场景关系、JSON 内容或插件数据，也不锁定后续写入。空列表不能证明删除安全。计划仅供核对，不代替授权或备份。

## 封面和头像的文件外键专项检查

主 API 和 Identity 的账号删除会检查文件所有权与业务引用两段实际外键。若两段均为级联删除，并且引用来自其他账号、学校或班级，接口返回 409。头像按原有逻辑清空。涉及必填文件时需先交接资源或模型。下述可选迁移只处理允许置空的图片，直接执行 SQL 删除账号不经过应用检查。

旧库删除账号时会同时删除该账号的文件。如果其他用户的头像、场景、实体、资源、类型、群组、学校或班级封面引用了这些文件，旧的外键会继续删除业务记录。专项命令将这八处可空引用的删除规则改为 `SET NULL`。文件消失时只清空相应的图片字段。普通文件删除仍然拒绝删除在用文件，自动清理仍然跳过在用文件。

范围限于主库的 `user_info.avatar_id` 和 `verse`、`meta`、`resource`、`phototype`、`group`、`edu_school`、`edu_class` 的 `image_id`。空间的图片已经使用置空规则。必填文件、作者、最后更新者、校长和快照创建者等其他外键不在范围内。专项检查通过不代表任意账号都可以直接删除。操作不会恢复历史数据。

1. 设置明确的 `MYSQL_DB`，使用可查看主库全部表和约束的维护账号执行只读的 `node src/console/index.js db/file-references/plan`。核对 `pending` 列表。只接受原始的单列外键或已置空的同目标引用。约束缺失、名称冲突、结构不符或存在悬空引用时，先单独核对。检查可能扫描大表。
2. 在副本上验证备份恢复、数据量、表重建所需的磁盘空间和锁定时长，复测主 API 与 Identity 的删除与头像更新。完成专项评审后选维护窗口，暂停写入及并行 DDL，保持外键检查开启。服务启动、初始化和通用升级均不执行这项调整。
3. 在获准的目标库单进程运行 `node src/console/index.js db/file-references/up --confirm=xrugc_ci`，将示例替换为实际库名。每张表用一条 `ALTER TABLE` 替换约束，新名称在原名后加 `-nullable`。MySQL 逐表提交。若中断，保持停写，运行只读计划核实已完成的部分并处理失败原因。重新执行会跳过已完成的表。
4. 运行只读的 `node src/console/index.js db/file-references/verify` 并确认 `status` 为 `current`。核对业务记录与文件引用后再恢复写入。需要回退时按已演练的备份恢复方案处理。回退应用版本不会撤销数据库变更。

## 专项命令和本地复测

```sh
node src/console/index.js web-mcp-p1-migrate/plan
node src/console/index.js web-mcp-p2-migrate/verify
node src/console/index.js web-mcp-authoring-migrate/plan
node src/console/index.js task51-migrate/plan --db=task51CoordinatorDb
```

Task51 保持独立。先核对连接指向预期的协调库及其 `migration` 表。只有确认计划精确包含一项、具备触发器所需权限后，才运行 `node src/console/index.js task51-migrate/up 1 --db=task51CoordinatorDb --interactive=0` 并再次检查计划。别名沿用旧命令参数，实际连接使用当前进程的 MySQL 环境。启用二进制日志时，普通单库用户创建触发器可能收到 MySQL 1419，请由数据库管理员处理。

离线运行 `node --test test/schema.test.js`。本机已有官方 `mysql:8.4` 镜像时，可运行 `XRUGC_SCHEMA_DOCKER_TEST=1 node --test test/schema.test.js`。集成测试只使用自己创建的临时容器，随机凭据，端口只绑定回环地址，禁用镜像拉取，结束后删除容器。为验证 Task51 触发器，仅该临时实例关闭二进制日志。

## 微信小程序开发站主动绑定

仅限开发站体验版。这里的独立表只存用户 ID、网站小程序身份摘要、可选 UnionID 摘要和创建时间。它不替代公众号绑定，不加入通用基线。运行前先在临时 MySQL 上运行 `XRUGC_MINI_DOCKER_TEST=1 node --test test/mini-login-integration.test.js`，核对开发库的 user.id 为有符号 INT、InnoDB，并确认该表不存在。开发 Identity 的原生注册写入方与主 API 须指向同一个开发库，双方对专用表需要 SELECT、INSERT 权限。

在一台开发 API 的工作目录执行一次 `node src/console/mini-dev-binding.js --confirm=bujiaban_development`。它同时校验运行开关、体验版本、配置库名和实际库名，仅创建 wechat_mini_dev_binding。普通启动不会执行建表。若同名表存在或权限不足，先检查现有定义和权限，不覆盖也不初始化数据库。

开发站一次扫码，手机确认后优先登录已绑定账号。仅在网页和手机都明确同意未匹配时可继续的情况下，原电脑可在三分钟有效期内用原用户名、密码验证并绑定，或明确注册新账号并绑定。原扫码会话只保留绑定所需的身份摘要，不存密码。新账号由 Identity 在单笔事务中创建并绑定。旧版本专用绑定码仍按原协议核验。扫码登录本身不会建号。关闭微信小程序登录开关可暂停该入口。回退镜像可保留专用表，不影响原有公众号数据。如需撤销关联，请按账号归属核验和正常会话撤销流程处理。

旧公众号扫码可留下 `wechat.user_id IS NULL` 的记录。开发站只有在 UnionID 逐字节相同且记录唯一、两个标识都有效、其他公众号记录及 `wx`、`user`、可选的 `auth_identities` 中均无关联归属时，才把它视为未注册。仅凭扫码记录不签发会话。绑定和注册在事务中重新核查，后续登录时再次检查。只向小程序独立表新增关联，公众号记录保持原样。

开发站注册此类账号前，先部署支持 `unionExactHash` 的 Identity 版本。该字段是原始 UnionID 的 SHA-256 摘要，仅用于这次内部注册核验。双方仍使用原有的归一化摘要检查冲突。未传新字段时沿用已有冲突检查。关联表查询失败时停止办理，只有未安装的可选旧身份表可跳过。不需要迁移或重建共享数据库。
