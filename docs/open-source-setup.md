# 开源部署与验证

运行环境为 Node.js 24。公共题库和本机练习可以在没有模型配置的情况下使用。API 原生运行 TypeScript；生产数据库使用 PostgreSQL 16，本地开发可以使用项目依赖中的 PGlite。

## 从空配置启动

在仓库根目录安装依赖：

```sh
npm ci
npm run build
```

两个终端分别启动：

```sh
npm run start:api
```

```sh
npm run dev
```

打开 `http://127.0.0.1:5173/quiz/`。API 默认监听 `127.0.0.1:3100`，默认接受来自 `http://127.0.0.1:5173` 的浏览器请求。Vite 已配置 `/quiz/api` 代理。首次启动创建 `server/data`；未设置管理员时，公共题库仍可使用，注册需要先由部署者建立管理员并生成邀请。

`server/.env.local`、数据库、导出的个人备份和生产环境文件不进入 Git。`server/.env.example` 只有配置字段与空凭据，是创建本机私有配置的参考。进程已有环境变量优先；生产环境由服务管理器提供配置，不能把环境文件放入静态资源目录。

## 首次管理员与注册

在本机私有环境文件中填写 `ADMIN_USERNAME` 和不少于 12 个字符的 `ADMIN_PASSWORD`，重启 API。首次启动按用户名创建管理员；已存在的账号不会被覆盖或重设密码。

管理员登录 `/quiz/#/ai`，通过账号菜单进入题库维护页 `/quiz/#/admin`，生成一次性邀请码。普通用户在注册表单中使用邀请码。管理员密码和邀请码通过私下渠道交付，不写入仓库、Issue 或聊天记录。初始化完成后可从启动配置移除 `ADMIN_PASSWORD`，原账号继续保存在数据库中。

部署者核验账号归属后，可以使用恢复码流程帮助用户重设密码。普通用户的恢复入口为 `/quiz/#/recover`；恢复成功撤销旧会话。恢复码一次使用且有有效期，交付方式与账号归属核验由部署者负责：

```sh
node --env-file=/绝对路径/私有配置.env scripts/issue-recovery-code.ts --username 需要恢复的用户名 --minutes 15
```

## 普通用户配置自己的模型

部署者先配置稳定的 `AI_CONFIG_ENCRYPTION_KEY`：32 字节随机值的标准 Base64 编码。可使用项目的初始化工具，它会保留已有的有效密钥且不打印密钥：

```sh
python scripts/configure-ai-encryption.py --env-file server/.env.local
```

这个辅助命令需要 Python 3；运行 API 本身只需要 Node.js。生产环境使用指定的私有环境文件路径。数据库备份必须与当时的加密主密钥配套保存，重启与升级继续使用同一个主密钥。

每位登录用户都可以在 `/quiz/#/settings` 填写 HTTPS 接口地址、模型和个人 Key。Key 在服务端加密保存，读取设置只返回掩码。保存配置、切换模型列表与发起能力验证是不同操作；用户主动发起聊天、流式或结构化能力验证时才可能产生供应商用量。

设置 `AI_DAILY_TOKENS` 后启用站点额度。`AI_API_KEY` 可为空：只要加密主密钥与站点额度有效，普通用户就能使用个人配置。需要站点默认模型时，由部署者在私有配置中设置 `AI_BASE_URL`、`AI_MODEL`、`AI_API_KEY`。

默认拒绝模型接口访问本地与私有网络。只有部署者明确需要访问自己控制的内网模型时才设置 `AI_ALLOW_PRIVATE_URLS=true`。`AI_CONTEXT_INPUT_BYTES` 是保守的请求输入预算，不代表未知模型的实际上下文窗口。

## 对话记忆与学习同步

对话页的「对话记忆」支持固定背景和有来源的结构化摘要。保存背景、查看摘要与预估整理不调用模型；「开始整理」会产生用量。自动整理为每个会话单独开关，默认关闭，触发的调用计入账号额度。原始消息保留，可从来源回到对应位置。

`LEARNING_SYNC_ENABLED` 默认是 `false`。先完成数据库恢复演练、加密主密钥恢复与协议验证，再启用同步。关闭或缺少能力标识时，客户端保持本机练习，不向旧服务提交同步操作。

开启后，用户在「学习记录 → 跨端同步」接入。首次接入先自动保存本机备份，再明确选择本机记录或空记录作为账号基线；已有账号基线的其他设备先选择使用账号记录。旧设备的汇总次数和 XP 不相加。访客数据只有用户明确选择后才可归入账号。

笔记、收藏、回答要点与每日目标使用版本冲突处理；两份文本保留，由用户选择或编辑合并。自评按不可变事件去重。代码草稿留在本机，未完成练习按设备区分，跨设备接续需要主动确认。

导入学习 JSON 只替换本机记录。接入同步的用户随后还需在同步卡片单独确认提交可合并字段；已有账号的次数和 XP 不会从旧备份重新累计。接入、导入与处理冲突前生成的本机备份可在同步卡片下载。

数据库回退可能让本机同步位置领先于账号。页面会显示「从账号重新拉取」：先备份本机，按稳定分页重新读取，再使用原请求标识重放待提交操作。不要通过清理浏览器存储来修复这类错误。

## 生产运行

生产环境需要 HTTPS、PostgreSQL 16 和仅供应用访问的数据库账号。设置 `NODE_ENV=production`、精确的 `APP_ORIGIN=https://你的域名` 与 `DATABASE_URL`；API 默认只监听回环地址。代理保留 `/quiz/api/` 路径，静态站点的根路径为 `/quiz/`。

安装生产依赖前先在构建环境执行 `npm ci && npm run build`。生产使用 PostgreSQL 时可安装 `npm ci --omit=dev`，随后运行 `node server/index.ts`；PGlite 属于开发依赖，空配置本地开发安装完整依赖。

API 与 Worker 可以同进程运行，也可通过 `SERVICE_ROLE=api`、`SERVICE_ROLE=worker` 分开。两者使用同一数据库、站点模型配置和稳定的个人配置加密主密钥。生产服务单元、代理与已有部署记录见 [原生部署说明](native-deployment.md)。

升级前保存数据库和私有配置，确认运行中任务已结束，再发布后端兼容扩展与前端。回退代码时保留新增用户数据，不用旧库覆盖正式库。备份目标、加密密钥与恢复演练由部署者保管，不能放进应用公共目录或浏览器可访问的文件。

## 加密备份与恢复演练

需要 PostgreSQL 16 客户端工具。部署账号先创建独立的备份密钥；现有密钥不会被覆盖：

```sh
node scripts/encrypted-backup.ts init-key --key-file /私有目录/backup.key
```

使用私有环境中的数据库连接，明确提供数据库名称与同一份环境文件：

```sh
node --env-file=/私有目录/quiz.env scripts/encrypted-backup.ts create --mode connection --database zhixu --environment-file /私有目录/quiz.env --key-file /私有目录/backup.key --directory /备份目录/zhixu --retention 14
```

备份使用同一 PostgreSQL 快照生成数据库内容和校验数据，并加密数据库及配套环境文件。成功目录可以复制到异地保存；解密密钥单独保管。`--retention 14` 保留最近 14 份完整备份，失败任务不会替代上一份完整备份。

恢复演练使用具有创建测试库权限的数据库账号，恢复到自动生成的隔离库，验证表行哈希与个人配置解密，不覆盖原库：

```sh
node --env-file=/私有目录/quiz.env scripts/encrypted-backup.ts verify --mode connection --database zhixu --bundle /备份目录/某次完整备份 --key-file /私有目录/backup.key
```

确实需要取出文件时，解密到新的私有目录：

```sh
node scripts/encrypted-backup.ts extract --bundle /备份目录/某次完整备份 --key-file /私有目录/backup.key --destination /新的私有恢复目录
```

解密产物包含数据库与环境文件。正式恢复前停止写入，先在隔离数据库验证，再按部署流程切换；持续使用恢复出的 `AI_CONFIG_ENCRYPTION_KEY`，否则原个人 Key 无法解密。

## 执行检查

```sh
npm run content:validate
npx vue-tsc --noEmit
npm run check:api
npm test
npm run test:api
node scripts/check-native.mjs
node scripts/check-secrets.mjs --self-test
npm run build
npx playwright install --with-deps chromium webkit
node scripts/verify-clean-start.mjs
```

`check-secrets.mjs` 只扫描 Git 可发布文件，发现问题时仅输出路径、规则和行号，不读取真实环境文件，也不输出凭据。`check-native.mjs` 使用 Node.js 24 检查后端与共享契约的原生 TypeScript 语法。

`verify-clean-start.mjs` 在 `test-results/clean-start` 创建全新临时目录，只复制代码和公开构建产物，复用已安装依赖，不复制 `.env` 或原数据库。它验证空配置启动、首次管理员、邀请注册、普通用户个人 Key 掩码、重启后的持久化，以及手机视口中公共题库的 PWA 离线刷新。所有账号和凭据均为临时生成，不调用模型；成功后清理该次临时目录。失败时保留合成测试数据供排查，不读取正式数据。

真实 PostgreSQL 验证使用单独的空测试库：数据库名须为 `zhixu_test`、`zhixu_ci` 或它们的后缀名称，使用具有创建隔离恢复库权限的测试账号。显式设置 `TEST_DATABASE_URL` 后运行 `npm run test:postgres`；脚本不会回退读取 `DATABASE_URL`。测试环境需安装 PostgreSQL 16 的 `pg_dump`、`pg_restore`、`psql`。

实际 CI 位于 [`.github/workflows/verify.yml`](../.github/workflows/verify.yml)，监听工作分支 push、PR 与手动运行，使用 Node.js 24、Chromium、WebKit 和 PostgreSQL 16。浏览器专项使用合成 API；`test:journey:live`、`test:memory:live` 和其他真实模型评测不进入常规 CI。真实供应商验证需要单独授权、预估预算并记录调用结果。

CI 通过表示对应提交完成了这些自动检查。实体 iPhone 的系统键盘语言切换、系统安装与供应商实际质量仍按单独验收记录确认。
