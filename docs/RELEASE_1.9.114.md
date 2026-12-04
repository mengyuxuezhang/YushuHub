# YushuHub 1.9.114

修复 AI 项目页在历史构建较多时刷新报排序内存不足。项目页按项目读取最新的桌面端和 Android 构建，兼容旧版合并构建。构建发布页仍可分页查看历史记录和日志。

使用 24,008 条构建记录在 MySQL 8.4 复现旧查询的排序内存错误。新查询和已有数据库的索引迁移在 MySQL 5.7 与 8.4 上均通过。浏览器已验证项目刷新、构建版本与产物链接、构建发布分页和日志。

标签 `v1.9.114` 对应 `cd5749477b25e25638802666e56708c7e34d604c`。中央管理端已部署，运行版本、构建摘要索引、摘要查询和公网项目页资源已校验。部署前完成应用、配置、数据库和更新源备份。

指定下游实例从当前运行的 `1.9.113` 识别到 `1.9.114` 可用，下载 ZIP 的 SHA-256、归档内容及包内版本均通过验证。下游以其实际更新源进行服务端只读验收。

公开清单 SHA-256 为 `1c5dda13d028d3911042ff51384f293db55cdc7ef30ea9ad3b5d94fbfd5cb0ae`。交付 ZIP SHA-256 为 `427774344ab171ba52ebe84e7cb440772971a947d32aca21d01a2cdb6c0adcbc`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.114) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.114.zip)
