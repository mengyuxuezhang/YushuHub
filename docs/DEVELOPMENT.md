# 开发指南

后端使用 Node.js 20+ 与 MySQL，Vue 开发工具链请使用 Node.js 22.12+ 或兼容的更新版本。首次运行执行 npm ci，复制 .env.example 为 .env 后配置独立测试数据库和管理员密码，执行 npm start。

## 目录职责

- cloud/ai-admin：服务启动与数据库兼容入口。
- src/routes：HTTP 参数、权限和响应。
- src/services：领域业务与外部服务适配。
- src/repositories：数据库访问。
- web-admin/src：Vue 管理界面源码。
- web/admin-v2：可部署的前端构建产物。
- scripts：检查、安装及打包。
- tools/admin-deployer：独立部署工具。

## 变更归类与交接

- 供应商协议、推理参数、用量换算和报价属于共用服务。先查调用方和合同用例，保留既有字段、计量单位与精度。破坏兼容时提供迁移和回退步骤。
- 账号、权益、组织权限、账务落库及界面属于本站业务。跨层需求拆开验证，避免向共用服务传递整套站点配置。
- 交接时记录提交、受影响接口、测试结果及未验证项。获准发版后按 [发布指南](RELEASING.md) 操作，下游按各自固定版本独立验收和升级。

### 委托构建的结束与升级

发起方的“结束”操作会先请求官方构建中心结束相同任务。中央按已认证的供应商、中央任务 ID 和发起方任务 ID 核对归属。只有排队或运行中的任务可转为手动结束，沿用 `failed` 状态并保留日志。中央已成功的产物不会被覆盖。结束本地下载仅取消本地传输。构建机可能仍在执行命令，迟到的完成回报不能改写已结束的状态。

先升级中央，再升级发起方。中央未确认结束时，发起方保留当前状态，刷新后可重试结束。旧版发起方只结束本地记录，若已有这种历史任务，应分别核对两端任务 ID。升级后遇到过期排队任务，请先结束旧任务，再按新源码发起构建。重试保留原版本，已成功的远端任务仍可重试下载。

同一项目和平台按版本排队，Android 还要匹配源码提交。不同版本的排队任务可由对应的构建机独立领取，运行中的同平台任务仍互斥，旧版合并构建继续与两个平台互斥。升级不会批量取消历史任务。

## 验证

### 离线验证共用模型服务

在仓库根目录安装依赖后执行 `npm run test:shared`。用例通过固定样例和模拟响应验证协议登记、任务分发、推理参数、图像规格、Token 缓存、积分与成本、按输出尺寸计费和语音用量。无需启动服务、连接数据库、配置供应商密钥或调用付费接口。

只验证跨模块输入输出时执行 `node --test src/services/shared-contract.test.mjs`，这组用例也随 `npm run check` 运行。调整 `src/services` 的协议、单位或计费字段时，应同步维护合同用例并核对实际调用方的兼容性。示例单价仅用于验证算术。离线测试不验证供应商连通性、真实报价或持久化账务。

### 完整回归

执行 npm run check 检查后端语法和基础回归；根据修改领域运行 package.json 中相应测试。集成测试使用独立数据库。名称包含 live 或 e2e 的脚本可能调用外部服务、消耗额度或写入数据，运行前阅读脚本并配置隔离环境。

前端执行 npm run admin:install、npm run admin:typecheck、npm run admin:test、npm run admin:architecture 和 npm run admin:build。构建会更新 web/admin-v2，需连同源码提交。npm run admin:dev 启动开发服务，API 代理指向本地后端。

保持组织、账号、角色与数据范围的边界，不把历史企业业务重新接入。第三方 Agent 接入需要自行实现账号、模型代理、权益和资源协议；桌面构建中心及其他产品的使用授权单独取得。

项目固定下载链接的配置、兼容迁移与反向代理说明见 [PROJECT_DOWNLOADS.md](PROJECT_DOWNLOADS.md)。

统一授权的复制/粘贴接入及双仓隔离验证见 [AUTHORIZATION_ONBOARDING.md](AUTHORIZATION_ONBOARDING.md)。

## 手机连接桌面的中继

管理员可在「平台设置 → 手机远程协作」单独开关本站的中继。新部署默认开启。首次保存前沿用环境变量 `CLIENT_REMOTE_RELAY_ENABLED`，未设置、空值或 `1` 表示开启，`0` 表示关闭。保存后以本站 `ai_platform_settings.client_remote_relay_enabled` 为准，立即生效，重启后保留。不同管理后台独立配置。

中继接口为 `/api/client/remote-desktop/v1`。默认允许本站各品牌使用，设置 `CLIENT_REMOTE_RELAY_PROJECT_ID` 可限制到指定品牌项目。桌面端和 Android 端需连接同一 HTTPS 管理后台，使用同一品牌项目和同一账号登录。关闭后，新的配对和远程操作返回 `503 REMOTE_RELAY_DISABLED`，未领取的配对码和队列中的请求失效。已绑定设备保留且仍可解绑，已经在电脑上运行的任务不会被终止。

中继使用单进程。持久绑定保存在 `data/desktop-pairs.json`，临时绑定最长八小时，进程重启后临时绑定需要重新配对。配对码五分钟有效。待分发请求超过十二秒即失效，收到过的请求 ID 在配对期间拒绝重新分发。多进程部署前需要共享队列和开关状态。

中继只处理配对码摘要、设备和请求标识、连接状态以及加密后的数据。不要在 HTTP 代理记录授权头、设备密钥或请求体。

### 客户端结算查询

登录客户端通过 `POST /api/client/credits/settlements` 只读查询本人的结算明细。正文包含 `kind` 和 `requestIds`。模型请求使用 `model` 和 1 到 128 个客户端 UUID，语音合成使用 `voice` 和 1 个原始幂等 UUID。返回 `data.items` 数组，每条包含请求编号、交易编号、结算状态和实际积分，模型有用量时另含输入、输出与总 Token。未返回的编号可能仍在结算或没有可访问记录，不可推断为免费。该接口不能重放请求。

聊天代理保留原来的上游 `request_id`。启动迁移在积分账本增加可空 `client_request_id` 和按用户查询的索引，记录有效的客户端 `X-Request-Id`。历史流水不回填。该编号用于关联，不作为授权或去重扣款的依据。语音复用现有任务数据，无需新表。

执行 `npm run test:shared` 和 `node --test src/routes/client-stream.integration.test.mjs`。隔离测试可设置 `TEST_SETTLEMENT_MYSQL_URL`，在临时库验证旧表升级、归属和六位小数精度。不要连接生产数据库。
