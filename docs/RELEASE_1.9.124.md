# YushuHub 1.9.124

修复同步测试包和发布安装包时，频繁更新传输进度导致 MySQL 二进制日志快速增长的问题。实时进度独立存储，重试时会忽略旧任务的延迟回调。升级时自动创建进度表，保留历史构建记录。

标签 `v1.9.124` 对应 `09a209918b8106fd84d14f3b500840ed7e210956`。中央管理端部署、官方更新清单、交付 ZIP 摘要以及指定下游的更新发现与包内版本核对通过。

公开清单 SHA-256 为 `b5dceed6a2506e1327a78885d4ad4cac0f5e2f847d8297730da9f8557311b41e`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.124) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.124.zip)
