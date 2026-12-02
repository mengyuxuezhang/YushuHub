# YushuHub 1.9.111

修复文本模型流式回复已结束、客户端停止读取时偶发漏记积分流水的问题。管理端识别完整结束帧后结算已收到的用量，中途取消沿用原有处理方式。

标签 `v1.9.111` 对应 `2e60a092d83c996a60f1fff3fec0858da6855e55`。发布门禁、中央管理端部署、官方清单、交付包摘要以及下游更新发现均已验证。指定站点升级后，Qwen 和 DeepSeek 各发起一次实际流式调用，均成功结算且各产生一笔积分流水。流水 Token 数与上游返回一致。

公开清单 SHA-256 为 `9c4156236bf9212f60a538070b0e05244b38f381b03e35704c39017808297517`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.111) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.111.zip)
