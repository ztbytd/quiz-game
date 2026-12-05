# 原生服务部署

阿里云采用 Node.js 24、Ubuntu PostgreSQL 16 和 systemd。API 与 Worker 同进程运行，监听 `127.0.0.1:3100`；Caddy 保留 `/quiz/api/*` 完整路径代理，Nginx 继续提供 `/var/www/quiz` 静态资源。

应用代码位于 `/opt/zhixu/releases/<Git提交>/`，`/opt/zhixu/current` 指向当前后端。Node 官方归档安装在 `/opt/zhixu/runtime/`，下载后核对官方 SHA-256。服务使用独立 `zhixu` 系统账号，内存上限为 512 MiB。服务单元见 `deploy/zhixu-api.service`。

私有配置位于 `/etc/zhixu/quiz.env`，由 root 持有、权限 0600；`EnvironmentFile` 在切换服务账号前读取。配置包含 `NODE_ENV=production`、`APP_ORIGIN=https://112.74.52.169`、本机 PostgreSQL 连接和现有 DeepSeek 参数。代码包和静态目录均不包含环境文件、数据库或模型凭据。

首次迁移将本机 PGlite 逻辑导出到私有文件，导入空 PostgreSQL 库，保留账号、个人题版本、会话、消息、笔记、公共发布、审计及用量。会话登录令牌不迁移，用户在生产地址重新登录。迁移前必须停止本地 API 并完成数据库备份。导出时传入显式绝对路径：

```sh
node scripts/export-local-db.ts --source /绝对路径/server/data --output /绝对路径/snapshot.private.local --offline
node --env-file=/etc/zhixu/quiz.env scripts/import-postgres.ts --input /绝对路径/snapshot.private.local
```

业务记录按完整行的多重集合校验，消除数据库排序规则差异；字段值、重复次数及题目 ID 均严格保留。JSON 以数据库文本传输，保留 SQL NULL、JSON null 与精确数值；日期保留时区和微秒。目标库非空时拒绝导入。

后端启动成功、模型连通及数据库内容核对后，新增 Caddy 的 API 路由并执行配置校验与 reload。最后使用 `scripts/deploy-release.py` 根据已审核的旧文件清单原子切换前端；脚本保留原静态目录。Caddy 配置及原站点额外备份在 `/var/backups/zhixu/`。`deploy/nginx-quiz.conf` 为清单设置 `application/manifest+json`，并让入口与 Service Worker 每次验证缓存。

## 运行

```sh
systemctl status zhixu-api
journalctl -u zhixu-api -n 80 --no-pager
curl --fail http://127.0.0.1:3100/quiz/api/v1/health
systemctl restart zhixu-api
```

重启前检查没有运行中生成任务。前端与后端代码可以分别回退，数据库保留不删除；题库恢复通过维护页新增发布。若回退服务配置，使用本次上线前保留的 Caddyfile，再校验和 reload。不要直接用旧数据库覆盖包含新学习数据的生产库。

## 备份

`zhixu-backup.timer` 每天生成 PostgreSQL custom-format 备份，保存在 `/var/backups/zhixu/`，权限 0600。脚本先写 `.partial`，完成后原子改名；失败保留部分文件供排查。此次上线需将一份备份恢复到新建的验收库并核对题目、个人内容和表数量，再删除该验收库。

```sh
systemctl start zhixu-backup
systemctl list-timers zhixu-backup.timer
pg_restore --list /var/backups/zhixu/对应文件.dump
```

每日备份保留在服务器；首次验收备份及经用户同意复制的连续输出更新前备份另有本机私有副本。自动跨主机或对象存储备份尚未配置。

## 2026 年 11 月 23 日上线记录

- 应用提交：`729fe548367094d40cb65ef5b01a4cec808c09bd`，前端 39 个文件逐一核对 SHA-256；在线版本可读 `/quiz/release.json`。
- 旧静态版本：`2fd31f0`，保留在 `/var/www/.quiz-before-729fe5483670`。旧代理和静态包在 `/var/backups/zhixu/bootstrap-20261123-95c935f/`。
- 导入 12 张业务表，共 7 行：1 个账号、2 个公共发布、2 个升级标记、1 条审计及 1 条用量；当前本机个人生成题、会话和全局笔记均为 0。最新公共发布包含全部 1011 道题、31 个专题。
- 初次逐行比对发现数据库排序规则不同，事务回滚；修复为完整行多重集合比较后，所有行和题目 ID 校验通过，未舍弃字段。
- 首次 PostgreSQL 备份：`/var/backups/zhixu/zhixu-20261123T143527Z-252845.dump`，恢复到独立库后逐表完整行及题目 ID 一致；验收库已删除。
- 原 Caddy 配置除 quiz API 路由外逐字保持，现有应用监听与服务状态保留。API 和 PostgreSQL 均只监听本机地址。API 初次检查无自动重启，内存约 73 MiB，整机仍有约 1 GiB 可用内存。
- 严格 HTTPS 的线上 Chrome 验收通过：390/1440 宽度导航、搜索、作答、笔记收藏与刷新恢复；Service Worker 激活后整页离线刷新、搜索及打开题目；清单及安装说明可用。隔离浏览器不执行操作系统级安装。
- 线上真实 AI 验收仅调用一次，约 2.4 秒完成，观察到 `text/event-stream` 的运行中片段及完成状态；刷新历史一致。验收会话已删除。另以实际 UI 补验登录、退出、刷新，退出后 `/me` 为 401。
- 未登录的 `/quiz/api/v1/me` 返回 401，表示当前没有有效登录会话；公共题库保持可用。AI 功能需登录。首次迁移不保留旧登录令牌。

## 移动端认证更新

移动端认证修复版本为 `485d107`，修复 Safari 自动填充未同步、提交失败清空密码及切换模式残留错误；后台仍为 `729fe54`，此次未重启或迁移数据库。39 个静态文件哈希核对通过，旧前端保留在 `/var/www/.quiz-before-485d107f8d2d`。双引擎回归和线上真实登录结果见 [移动端认证修复](mobile-auth-fix.md)。

## AI 输入法兼容更新

输入法兼容更新版本为 `2948692`，仅更新组合输入保护、手机回车行为、焦点布局复核和登录密码输入会话清理。39 个文件哈希核对通过，原前端保留在 `/var/www/.quiz-before-29486925e8f9`；后台、数据库和代理均未重启。合成事件回归及未能实机确认的系统语言键现象见 [AI 输入法检查](mobile-ime-check.md)。

## AI 首屏与模拟入口布局更新

静态前端 `4cc8af1` 修复模拟入口间距、AI 空会话下方留白与短屏外层滚动。39 个文件逐项核对哈希，原前端保留在 `/var/www/.quiz-before-4cc8af18f245`，后台仍为 `729fe54`；所有服务持续运行。五种视口和长内容验证见 [布局修复](layout-fix.md)。

## 检索入口范围更新

静态前端 `db533effbe4df752a356fc672a1789cf9d1ec200` 移除顶部全局搜索及全站检索快捷键，保留题库等页面的局部搜索。39 个静态文件逐一核对哈希，原前端保留在 `/var/www/.quiz-before-db533effbe4d`。后台仍为 `729fe54`，API、Nginx、Caddy、PostgreSQL 均正常运行，没有重启后台或迁移数据库。

严格 HTTPS 的线上版本接口与健康检查通过。隔离 Chromium/WebKit 各 2 组检索专项通过，覆盖手机、电脑、普通练习、模拟面试和题库检索；API 请求均由夹具处理。验证范围见 [检索入口调整](search-scope.md)。已有 PWA 用户刷新后点击「保存并更新」加载新版。

## AI 输入框回缩更新

前端 `b5895e6e3b9d06d9621af2e37bfaef8cfbe07117` 修复长文本发送后空框不回缩，并补上长草稿首次挂载和会话切换后的高度计算。39 个文件哈希逐项一致，上一版保留在 `/var/www/.quiz-before-b5895e6e3b9d`。后台仍为 `729fe54`，所有服务正常，未重启后台或迁移数据。

线上严格 HTTPS 的版本和健康接口通过，Chromium/WebKit 输入框专项各 8/8 通过，覆盖手机和电脑。连续发送、失败保留和草稿恢复的测试范围见 [输入框回缩修复](composer-resize-fix.md)。

## 连续流式输出更新

前后端 `eeedacaa9353165c6bfb8f16a45ad1dcec95cbdc` 先在 3125 临时端口以 API-only 模式完成原生 Node 启动和题库一致性检查，临时服务随后停止。确认无排队或运行中的任务，完成备份后切换 `/opt/zhixu/current` 并重启 API；旧后端 `729fe54` 保留在原 release 目录，依赖锁文件相同，复用该目录的生产依赖。

数据库备份保留于 `/var/backups/zhixu/zhixu-20261124T155928Z-267059.dump`。可选的本机下载步骤曾被自动审批拒绝，原因是备份包含账号和学习记录、缺少复制到本机的明确授权；当次部署移除下载步骤，仅保留服务器备份，未变更数据表或清理业务记录。用户随后明确同意本机复制，已将该备份保存到仓库外的私有备份目录，核对服务器与本机 SHA-256 一致，并通过备份归档目录检查；副本未纳入 Git。

前端 39 个文件哈希逐项一致，旧前端位于 `/var/www/.quiz-before-eeedacaa9353`。公网 HTTPS 版本与健康接口正常，API 自动重启次数为 0。真实模型单次请求收到 151 个增量，间隔中位数约 31ms；已部署资源的 WebKit 手机和电脑原生 SSE 专项 10/10 通过，测试会话清理成功。详见 [连续输出](live-streaming.md)。

## 通用面试准备更新

此次通用化上线前后端为 `bac1d33c465226faf02ecac9f49c5030596adb17`，公共题库为 `2026.12.04-general.1`。先将服务器备份恢复到独立临时数据库，在 3125 API-only 服务中验证升级后与新题库完全一致、10 张私人表逐行一致，正式数据库在预检阶段保持原样。临时服务和临时数据库已清理。

确认没有运行中或排队任务，备份至 `/var/backups/zhixu/zhixu-20261204T155552Z-447869.dump` 后切换后端，启动时原子发布通用修订：113 字段、19 道题递增版本，冲突为 0。全部 1011 题和实体 ID 保留；旧发布历史保留，没有改动数据表。

前端 39 个文件哈希逐项一致，旧静态目录保留在 `/var/www/.quiz-before-bac1d33c4652`，旧后端 `eeedaca` 目录仍在。公网题库与已审核 seed 深度相等，健康检查和各服务正常；线上 WebKit 手机、电脑各 6 组检查通过。当前文案、缓存兼容与测试范围见 [通用面试准备](generic-preparation.md)。

## 个人 AI 配置更新

2026 年 12 月 5 日，前后端更新至 `8e4e04e631eeb3c54a91b762981c5bf535bf0d0d`。每个登录账号可通过 `/quiz/#/settings` 保存自己的接口、模型与 Key。新增 `user_ai_settings` 表，现有表结构和题库保持原样；密钥以 AES-256-GCM 密文保存，解密主密钥位于原服务器私有环境文件，API 与 Worker 共用。

初始化前的环境文件保留于 `/var/backups/zhixu/quiz-env-before-personal-8e4e04e631ee.private.env`，正式切换前的数据库备份为 `/var/backups/zhixu/zhixu-20261204T163009Z-448910.dump`。这些私有文件均留在服务器，未下载。后续备份需分别保留当前环境中的稳定加密主密钥与数据库。

隔离数据库启动前后 13 张原有表的完整行 SHA-256 及行数一致；普通角色读取配置和 CSRF 校验通过。正式切换前确认无排队或运行任务，切换后健康检查正常，API 自动重启次数为 0。公共题库保持 `2026.12.04-general.1`、1011 题，41 个静态文件哈希逐项一致。旧后端 `bac1d33` 与旧前端 `/var/www/.quiz-before-8e4e04e631ee` 保留。

线上普通账号使用虚构凭据完成保存、刷新、掩码和恢复默认验收；测试配置已删除，未触发模型请求。设置专项和本次真实模型验收范围见 [个人 AI 设置](personal-ai-settings.md)。

## 独立 AI 会话导航更新

2026 年 12 月 5 日，静态前端更新为 `963aab1be2028b9540db4bceb4b5d9df5b23074c`。AI 会话侧栏与学习导航分开，新对话固定在会话区顶部、账号与设置固定在底部；手机采用显式新对话按钮和独立历史抽屉。

本次只原子替换静态资源，41 个文件哈希逐项一致，上一版保留于 `/var/www/.quiz-before-963aab1be202`。后端仍为 `8e4e04e`，API、Caddy、Nginx、PostgreSQL 均正常运行，未重启后台或迁移数据库。严格 HTTPS 的版本与健康检查通过，线上 WebKit 导航专项 9/9 通过。检查范围见 [AI 会话导航](ai-navigation.md)。

同日侧栏视觉修订更新前端至 `c41e772cda1dd07d2baabd28d13e6ea6a5cb3793`：简化品牌、收紧新建和搜索区域，将返回学习移至底部，并区分空历史与搜索无结果。41 个静态文件哈希一致，旧版保留于 `/var/www/.quiz-before-c41e772cda1d`；后端未重启，题库和数据未变。线上严格 HTTPS 版本与健康状态正常，WebKit 手机及桌面的空/单会话检查通过。

## 完整会话历史与检索更新

2026 年 12 月 5 日，前后端更新至 `87beb405ab973b5b7c9532697756227365d2aa93`。新增会话目录版本、稳定消息顺序及分页接口，支持完整标题和正文检索、命中消息定位与长对话分批读取；离线转移升级为 v3 并兼容 v1/v2。

先在恢复备份的独立 PostgreSQL 数据库验证 14 张原业务表的原有列行数与行哈希一致，再以 1000 条会话、20160 条消息完成分页、字面检索、定位和版本变化检查。3 并发、每类 24 个预热样本的列表 P95 为 71.29ms，正文搜索 P95 为 492.11ms。夹具清理后原表再次一致；临时 API 与数据库随后清理，未调用模型。

正式切换前无排队或运行任务，备份保留于 `/var/backups/zhixu/zhixu-20261204T181249Z-450958.dump`。旧后端 `8e4e04e` 保留，旧前端位于 `/var/www/.quiz-before-87beb405ab97`，41 个新静态文件哈希一致。题库保持 1011 题，严格 HTTPS、真实普通账号的只读分页及检索、线上 WebKit 10 项交互验收通过。各服务正常，API 自动重启次数为 0；详细范围见[完整会话历史与检索](history-search.md)。

## 主动对话记忆与新默认模型更新

2026 年 12 月 5 日，前后端更新至 `66dd755e2e0db6f6d876844424c75895a9bd0337`。新增固定背景、主动整理、结构化来源、版本修正和上下文预算。站点默认服务改为 `https://us.xigong.cloud/v1`、`deepseek-v4.1-flash`，用户提供的 Key 仅保存于私有环境，原加密主密钥保留。

隔离恢复预检新增 3 张表，15 张原表完整行、原有列及行数一致；30 轮夹具通过版本冲突、幂等、预算、取消及清除检查。预检清理服务和临时库后写入 root 私有凭据，正式激活核对凭据、全部源码与环境哈希。首次临时文件名重叠被检查拦截并回退，修正后重新备份、切换成功。

数据库备份为 `/var/backups/zhixu/zhixu-20261204T185109Z-452105.dump`，原环境为 `/var/backups/zhixu/quiz-env-before-memory-66dd755e2e0d.private.env`。旧后端 `87beb40` 和旧前端 `/var/www/.quiz-before-66dd755e2e0d` 保留，41 个静态文件哈希一致。题库保持 1011 题，所有服务正常，API 自动重启为 0。

线上普通账号验证真实记忆保存与刷新、停用、清除，WebKit 记忆交互 10 项通过。一次线上合成提问验证新默认模型、固定背景及 SSE，服务报告 205 tokens，夹具会话已清理。完整用量、长代码真实模型场景和测试范围见[对话记忆](conversation-memory.md)。


## 跨端同步与加密备份

剩余功能采用一次合并发布。上线预检先恢复生产快照，再验证新增的 12 张学习表和恢复码表。18 张原表的旧字段、行数及完整行哈希逐项一致。隔离账号连续提交同一作答仅计一次 XP。预检结束已销毁临时数据库。

上线前的同机加密备份已实际恢复，核对了 18 张表及 1011 题。生产库当时没有已保存的个人模型 Key；个人 Key 解密在独立 PostgreSQL 16 测试库用合成凭据验证。运行版本取自[线上版本清单](https://112.74.52.169/quiz/release.json)，发布后的最近一次备份与演练记录可在登录维护账号后查看[维护页](https://112.74.52.169/quiz/#/admin)。功能入口、质量数据及回退方式见[合并发布说明](unified-release.md)。
