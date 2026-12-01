# YushuHub 1.9.105

修复桌面端固定更新入口。管理后台原址返回更新说明和历史记录，已安装的桌面端重新检查更新即可读取。安装包继续通过对象存储下载。

标签 `v1.9.105` 对应 `a65efc36e04b4853e209e309157574dadddbaa53`。中央管理端部署、官方更新清单、交付 ZIP 摘要以及指定下游的更新发现与包内版本核对通过。

公开清单 SHA-256 为 `ed91f417d8da9924f7dbb65a35b24acffef9ed5f3617ea77b2ad80d4956fc471`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.105) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.105.zip)

梦羽代理后台已升级至 1.9.105。禁止跟随跳转时，桌面端固定入口的 latest.json 原址返回 HTTP 200，内容与升级前对象存储的正式清单一致，包含 3.0.116 的更新说明及此前 9 个版本的记录。latest.yml、EXE 和 .blockmap 继续跳转到原对象存储地址。 [桌面端固定更新清单](https://agent.mengyulab.cn/updates/ai/mengyu-agent/latest.json)
