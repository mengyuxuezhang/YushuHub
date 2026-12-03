# YushuHub 1.9.113

修复成本看板顶部卡片的金额和积分溢出。字号根据卡片宽度调整，超长数值自动换行，保留原有显示精度。已在 Chrome 验证 390 至 1920 像素窗口，以及超长金额、积分和负毛利。

标签 `v1.9.113` 对应 `3691f3dd966b981b5e6918187f10e96a4556c802`。发版门禁、中央管理端部署、公开页面和新指纹的成本看板样式均已校验。部署前已备份应用、配置、数据库和原更新源。旧地址与正式地址返回同一份更新清单。

指定下游实例运行 `1.9.112`，经其实际配置的更新源读取 `1.9.113`，新版判定、下载摘要、归档内容和包内版本检查均通过。验收通过服务端只读检查完成，后台登录态提示和下游实际升级未验证。

公开清单 SHA-256 为 `ce39298146d3f90f527e7848f7c6277aafd4c659879368286644bd7e17c3f259`。交付 ZIP SHA-256 为 `d9584cef1c7b44d919875c694e5f681cc0f9cb235e7b86350df3012ab4a29b17`。 [GitHub Release](https://github.com/mengyuxuezhang/YushuHub/releases/tag/v1.9.113) · [官方更新清单](https://updates.okpa.cn/agent/ai-admin/latest.json) · [官方更新包](https://updates.okpa.cn/agent/ai-admin/agent-ai-admin-v1.9.113.zip)
