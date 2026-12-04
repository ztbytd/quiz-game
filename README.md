# 知序

响应式 Web + PWA 面试学习应用，提供专题练习、复习和独立 AI 交流入口。AI 页面参考 Claude 的桌面与移动端会话组织，采用左侧历史、集中输入、连续阅读与按需展开的题目资料。

## 当前功能

- 专题、章节和单题练习，选择、判断、口述与本机代码练习。
- 通用前端面试清单、知识点检索、关联追问和回答笔记。
- 独立 AI Tab、会话历史、题目关联、多轮交流、实时增量与连续显示、断线恢复。
- 会话历史分页、标题与正文检索、命中消息定位及长对话消息分批读取。
- 会话固定背景、主动整理记忆、摘要来源定位及修正，按预算保留完整近期问答。
- 每个账号可在 AI 设置中配置个人接口、模型和 Key，支持连接测试与恢复站点默认。
- 基于实际回答的点评、动态追问、可配置模拟面试与逐题复盘。
- 指定范围、难度和数量生成练习，逐题检查后保存到个人题库。
- 维护者修订、审核、发布和恢复题库，内容更新无需重新部署前端。
- 个人对话笔记编辑、题目笔记、收藏、自评、对话导出和备份。
- 邀请账号、资源权限、CSRF、持久任务、幂等、取消和 tokens 额度。
- IndexedDB 本地学习、账号隔离、离线题库和手动应用更新。

前端为 Vue 3 + TypeScript，后端为 Fastify，生产数据库为 PostgreSQL。开发和集成测试使用 PGlite。服务端保存对话、生成题、发布、笔记和用量；学习进度自动跨设备同步尚未实现。

本版保留全部 1011 道题及个人题库。最早旧版迁移包含一次学习记录重置，按独立标记只执行一次；本次通用化更新保留当前进度、笔记和个人题库。

## 本地运行

需要 Node.js 24 和 Python 3。将 `server/.env.example` 复制为 `server/.env.local`，填写初始账号配置。站点默认模型 Key 可选；账号可在登录后自行设置个人服务。初始化个人 Key 的服务端加密密钥后启动：

```sh
npm ci
python scripts/configure-ai-encryption.py
npm run dev:all
```

打开 `http://127.0.0.1:5185/quiz/#/ai`。当前生产站点默认使用 `https://us.xigong.cloud/v1` 和 `deepseek-v4.1-flash`，凭据保存在私有环境中；每个账号也可使用个人配置。阿里云入口为 [知序](https://112.74.52.169/quiz/)，AI 后端已上线。真实模型链路已跑通，普通点评仍出现过错误判定遗漏的样例，详见检查报告。

私有环境配置与数据库目录被 Git 和 Docker 构建上下文排除。不要将密钥放进 `VITE_` 变量。

个人设置入口为 `/quiz/#/settings`。加密密钥需在 API 和 Worker 间保持一致，并与数据库分别备份；本地初始化和私有模型地址配置见 [个人 AI 设置](docs/personal-ai-settings.md)。

## 验证

```sh
npm run content:validate
npm test
npm run check:api
npm run test:api
npm run build
npm run test:ai-ui
npm run test:journey
npm run test:journey:live
npm run test:e2e
```

AI 界面测试使用独立内存数据库和测试 provider，不调用真实模型。生产浏览器回归覆盖 PWA、离线练习、备份、刷新恢复、选择题顺序与代码隔离。截图位于 `test-results/`。

`test:journey:live` 会调用私有配置中的真实模型；测试账号及内容位于临时数据库，不修改用户现有记录。本轮完成 15 组固定交互流程、7 组专项界面回归和 153 道题的语义抽查；真实模型重复调用仍有点评误判，具体修订和检查范围见 [检查报告](docs/qa-report-2026-11-23.md)。

## 项目目录

```text
src/                 Vue 页面、学习领域规则与浏览器仓储
packages/contracts/  前后端及模型输出契约
server/              API、数据库、模型适配与后台任务
scripts/             启动、校验、配置和浏览器验收
public/              图标与许可声明
tests/               学习规则及存储边界测试
docs/                最新架构、设计、功能方案与运行说明
```

## 运行与部署

前端入口为 `/quiz/`，API 为 `/quiz/api/v1/`。当前阿里云采用 Node.js 24、PostgreSQL 16 和 systemd，API 与 Worker 同进程运行。Caddy 优先代理 API，Nginx 提供静态前端；配置见 [原生部署说明](docs/native-deployment.md)。`Dockerfile.ai` 和 `compose.ai.yml` 保留为其他环境的容器部署方式，未在当前主机运行。

本次改造位于 `app-rebuild-20261123` 分支，当前生产前后端均为 `66dd755`，公共题库为 `2026.12.04-general.1`。保留全部 1011 道题；对话记忆上线前已在服务器隔离数据库中验证，15 张原表的全部原有列逐行一致。[对话记忆](docs/conversation-memory.md)、[完整会话历史与检索](docs/history-search.md)、[独立 AI 会话导航](docs/ai-navigation.md)、[个人 AI 设置](docs/personal-ai-settings.md)、[通用面试准备](docs/generic-preparation.md)、[移动端认证修复](docs/mobile-auth-fix.md)、[AI 输入法兼容修复](docs/mobile-ime-check.md)、[首屏布局修复](docs/layout-fix.md)、[检索入口范围调整](docs/search-scope.md)、[AI 输入框回缩修复](docs/composer-resize-fix.md) 和 [连续输出](docs/live-streaming.md) 已上线；输入法文档单独记录实体 iPhone 系统语言键尚未验证的边界。

- [架构说明](docs/architecture.md)
- [设计说明](docs/design.md)
- [AI 学习方案](docs/ai-learning-plan.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)
