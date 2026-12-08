# YushuHub 1.9.116

官方技能、插件、专家和 MCP 图标随目录同步保存到下游。桌面端从所属代理商后台加载图片。图标内容变化会生成独立修订，桌面端刷新市场目录后即可显示。

标签 `v1.9.116` 对应 `1a0663077182054dcf26dda9cc7d9898a7a3cc83`。先备份并更新中央管理端，再备份并更新指定下游。两站公网运行版本均为 `1.9.116`。

使用仅授权给试点的临时技能完成验收。中央仅替换封面后，下游检测到一项更新，技能包版本、版本标识和 SHA-256 一致。终端目录返回下游图片地址，Electron 图标组件从试点域名获取并显示了两次修订。临时技能、图标和测试账号已清理。

试点验收通过后发布唯一官方更新清单。从公网和试点服务器分别下载交付 ZIP，确认摘要、包内版本和清单一致，并验证 `1.9.115` 可发现该更新。其他下游可通过现有官方更新入口升级。

公开清单 SHA-256 为 `f7ae3cff6268a6d10cee55a485cb22e43a928ecb4faf92044bb521a0058e248d`。交付 ZIP SHA-256 为 `c06f5dfcc9382e867188a1cc26a03c1da73a29617fbf1c19a658ee8832280cef`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.116) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.116.zip)
