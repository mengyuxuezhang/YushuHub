# YushuHub 1.9.115

修复构建发布页在历史记录较多时分页报排序内存不足的问题。管理端按索引确定当前页的任务，再读取构建详情。页面直接显示服务端返回的搜索与筛选结果。

使用 24,008 条构建记录在 MySQL 8.4 复现旧版第一页、每页 20 条时的错误。新查询和已有数据库的索引迁移在 MySQL 5.7 与 8.4 上均通过。Chrome 验证了翻页、版本搜索、状态筛选、重置、构建日志和 AI 项目页的最新构建。

标签 `v1.9.115` 对应 `217e200b36e6aebae3fb1ee79d9eb83aceb6caf8`。中央管理端已部署，两个分页索引、前两页查询、任务搜索、AI 项目摘要和公网构建发布页资源均已校验。部署前完成应用、配置、数据库和更新源备份。

指定下游实例从当前运行的 `1.9.114` 识别到 `1.9.115` 可用。服务端只读验收通过，下载 ZIP 的 SHA-256、归档内容和包内版本均一致。

公开清单 SHA-256 为 `5baa2b771811cdb9ae4ab3e5aecd4c5882f31526e0367648213b96a090ab2fe1`。交付 ZIP SHA-256 为 `113c4070d702d075035873cf61c125e8b469e4ff5b160ebab8a7219faa262171`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.115) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.115.zip)
