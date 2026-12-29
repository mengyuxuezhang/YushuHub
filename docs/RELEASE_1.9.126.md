# YushuHub 1.9.126

修复代理商结束构建后官方构建中心仍排队的问题。结束委托任务时先确认中央结果，再更新本地状态。不同源码版本的单平台排队任务不再互相阻塞，运行中的任务仍受保护。旧版任务请先结束，再按最新源码新建构建。代理商管理端升级后即可使用同步结束功能。

标签 `v1.9.126` 对应 `77d7ea2df788518f035793181295a7ae517b91ea`。中央管理端部署、官方更新清单、交付 ZIP 摘要以及指定下游的更新发现与包内版本核对通过。

公开清单 SHA-256 为 `5c4aeceeb42cd9899cfbc1f086e18596e87e311df7224f2a9db4ac7a00bc7bc5`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.126) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.126.zip)
