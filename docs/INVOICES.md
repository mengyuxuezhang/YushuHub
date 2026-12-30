# 订单中心与开票管理

## 开启和处理

拥有支付中心权限的工作人员可以在「支付中心 → 开票管理」打开「允许用户申请开票」。开关按支付账户保存，默认关闭。关闭期间用户仍可查看购买记录和开票进度，工作人员仍可处理已提交的申请。

1. 用户在订单中心选择本人一笔或多笔已支付订单，核对总金额，填写个人或企业抬头和收票邮箱。企业抬头还需填写税号。每次最多合并 50 笔，共用一个抬头和一张发票。
2. 工作人员在「开票管理」筛选待处理申请，核对订单、金额和抬头。可按申请编号、订单号、申请人、抬头、邮箱或发票号码搜索。
3. 资料正确时，工作人员在现有开票系统开票，手动发至收票邮箱，再回到后台登记发票号码。同一支付账户的发票号码不能重复。登记操作只记录处理结果，系统不会自动开具发票或发送邮件。
4. 资料有误时，填写原因并驳回。用户可以查看原因并重新选择订单申请。管理端保留已驳回的申请及其原订单明细。

## 接口与数据

接口沿用原有登录方式及 `success` 和 `data` 响应结构。管理接口沿用 `payments.manage` 权限和支付账户的数据范围，服务端从登录会话确定操作人及数据归属。

| 接口 | 用途 |
| --- | --- |
| `GET /api/client/payment-orders` | 按 `page` 和 `pageSize` 分页查询本人订单。返回 `enabled` 和每笔订单最近一次申请 `invoice`，无申请时为 `null`。 |
| `POST /api/client/invoices` | 提交 `orderIds`、`titleType`（`personal` 或 `company`）、`title`、`taxId` 和 `email`。个人税号留空，企业税号为 15 至 20 位字母或数字。 |
| `GET /api/invoices` | 按 `page`、`pageSize`、`search`、`status` 查询开票申请、所属订单和开关。状态为 `pending`、`issued` 或 `rejected`。 |
| `POST /api/invoices/settings` | 用布尔值 `enabled` 更新开关。 |
| `POST /api/invoices/:id/issue` | 登记 `invoiceNo`，最多 64 个字符。 |
| `POST /api/invoices/:id/reject` | 记录 `rejectReason`，最多 500 个字符。 |

金额由服务端读取人民币订单的实付分值并求和。未支付、已退款、金额无效、他人订单及已申请未驳回的订单不能开票。批次中任何一笔不符合条件都会回滚整批。提交时开关关闭返回 403 和 `INVOICING_DISABLED`，订单冲突返回 409 和 `INVOICE_ORDER_CONFLICT`，客户端应刷新后再选择。登记已开票时会再次核对订单和金额。

## 升级与测试

先升级管理端，再启用支持订单中心的客户端。初始化会按需新建 `ai_invoice_settings`、`ai_invoice_requests` 和 `ai_invoice_orders` 三张表。旧版支付接口继续可用，开票操作不会修改会员、支付和积分记录。发票抬头、税号及邮箱包含用户资料，备份和查询应遵循现有权限管理。

运行 `npm run check` 可执行输入与金额校验。指定独立测试实例的 `TEST_INVOICE_MYSQL_URL` 后，`node --test src/routes/invoices.test.mjs` 会创建随机临时库，验证账号隔离、并发、驳回和处理结果，并在结束后清理。测试使用模拟订单。
