# YushuHub 1.9.119

修复授权中心短时不可达时，后台登录和刷新可能因重复等待而超时的问题。优化构建日志写入和任务查询，减少大体积品牌资源带来的内存压力。服务启动时如遇 MySQL 尚未就绪，将自动等待并重试连接。

标签 `v1.9.119` 对应 `508939c71af61da34794e12c06b60e6c46be7b79`。中央管理端部署、官方更新清单、交付 ZIP 摘要以及指定下游的更新发现与包内版本核对通过。

公开清单 SHA-256 为 `f265566168394c877269ba28d751d37bec90557168d1f2b9615be3c9368d3717`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.119) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.119.zip)
