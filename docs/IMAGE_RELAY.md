# 出口带宽有限时，怎样复用多轮对话里的图片

适合自建管理端的团队。先用本页的离线测试评估，再决定是否接入自己控制的第二台服务器。[完整示例](../examples/image-relay/)使用 Node.js 内置模块，默认安装不会启动它，也不会改变管理端的请求、授权和计费行为。

## 先判断瓶颈

用户追问一句话，客户端可能会把历史中的截图再发一遍。如果有 12 张截图共 9 MB，管理端上行只有 3 Mbit/s，单次上传就约需 24 秒。反复上传相同内容时，可以把图片缓存在一台上行更快、到供应商连接稳定的机器上。

| 网络路径 | 变化 |
| --- | --- |
| 客户端 → 管理端 | 仍传完整上下文。这一段慢，需要另外优化客户端 |
| 管理端 → 加速节点 | 首次发送完整图片，后续只发送缺少的图片、内容标识和其余 JSON |
| 加速节点 → 供应商 | 恢复完整请求并校验字节后发送。模型看到的历史和用量口径保持原样 |
| 加速节点 → 管理端 → 客户端 | 返回 JSON 或 SSE，沿用管理端的流处理、用量结算和错误处理 |

先测首轮、相同图片的追问、追加图片三种情况。主要等待出现在模型生成、纯文本请求或客户端上传时，建议保留原路径。图片传输缓存与供应商的提示词缓存分别统计，不能据此推断模型费用下降。

## 先跑离线验收

在仓库根目录用 Node.js 22.12+ 或 24 运行。以下命令使用临时目录、回环端口和模拟供应商，无需数据库、真实上游凭据或付费模型。

```bash
node examples/image-relay/smoke.mjs
node --test examples/image-relay/tests.mjs examples/image-relay/cache-tests.mjs
```

第一条验证配置生成、默认关闭及节点健康响应。第二条覆盖分片还原、请求隔离、滑动过期、网络异常、SSE、取消以及结果未知时不重发。模拟时钟按小时推进，不用实际等待六小时。

可选的[十二图验收脚本](../examples/image-relay/verify-inputs.mjs)只读本地文件。准备 12 张互不相同的测试 PNG，依次命名为 `p01.png` 到 `p12.png`，每张大于 384 字节，合计建议小于 14 MiB。运行 `node examples/image-relay/verify-inputs.mjs 测试图片目录`。脚本模拟首次写入、第 5 小时访问、第 7 小时再次访问、随后闲置 6 小时和回填后访问。预期命中数依次为 0、12、12、0、12，每次还原都应逐字节一致。

## 选择部署方式

**原有管理端负责所有业务决策。** 保留登录、项目访问、模型权限、余额预检、供应商选择、响应证明、扣款和流水。示例只替换已经通过这些检查的聊天请求最后一次 HTTP 传输。

- 可以维护自有管理端分支时，在单一传输调用点接入。下一节给出调用示例。
- 需要保持官方安装目录不变时，将同版本的候选管理端放在独立目录和端口，仅接收指定聊天路由。停用该实例的迁移、调度和发布任务。反向代理默认走原服务，只有通过下文验证才向候选实例分流。示例未附带站点专用的进程管理和分流配置，部署前需要自行完成这一层。
- 固定上游模式继续使用管理端指定的官方地址。自定义模式也只能使用管理端已经选定并在两端明确允许的完整地址。禁止让终端用户通过请求参数指定节点或上游。

**信任边界会变化。** 加速节点会在内存中接触图片、请求正文和当次上游凭据，供应商会看到该节点的出口地址。只选择获得运营方授权、可控制的服务器。核对供应商访问范围、出口 IP 限制和数据处理要求。无法接受该边界时保持关闭。节点不需要管理端数据库、登录密钥或供应商密钥文件。

## 准备两台机器

以下为 Linux 示例。使用隔离的服务账号，在源码目录之外生成一套专用配置。替换两个示例地址，最后一个参数可重复传入多个已经批准的完整聊天地址。

```bash
node examples/image-relay/init.mjs /var/lib/image-relay \
  https://relay.example/relay/call \
  https://provider.example/v1/chat/completions
```

[初始化脚本](../examples/image-relay/init.mjs)要求新目录，避免覆盖现有配置。生成的两个文件共享随机生成的认证和加密材料。只把 `edge.json` 安全送到加速节点，管理端使用 `manager.json`。路径调整后同步修改其中的 `gate` 和 `pause`。限制文件为服务用户可读，禁止提交到仓库或放到 Web 根目录。不同租户的独立部署分别生成配置。轮换前关闭分流，完成两端替换和验证后再启用。

### 在加速节点启动服务

复制示例代码和节点配置，使用独立非特权进程运行。将这个启动命令交给系统的服务管理器，设置异常重启、开机启动和日志轮转。

```bash
node examples/image-relay/edge.mjs /var/lib/image-relay/edge.json
```

默认监听本机 8120。使用可信 HTTPS 反向代理，仅允许管理端访问精确路径。以下片段放进现有 HTTPS 虚拟主机，路径要与初始化时一致。在防火墙或入口增加来源限制，不直接开放内部端口。

```nginx
location = /relay/call {
    client_max_body_size 24m;
    access_log off;
    proxy_pass http://127.0.0.1:8120;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_next_upstream off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

代理必须原样传递签名头，避免记录请求正文、完整请求头和图片。保持两端时钟同步。先在管理端执行健康检查，成功时输出 `ready`。该检查只验证到节点的通信，供应商可达性还需单独核对。

```bash
node examples/image-relay/check.mjs /var/lib/image-relay/manager.json
```

### 在管理端接入传输

参考[聊天路由](../src/routes/client-api.mjs)和[适配器](../examples/image-relay/adapter.mjs)。每个进程创建一个实例。未指定配置、配置不可用、开关关闭或健康检查未通过时，适配器调用原有 fetch。以下代码展示接入位置，`init` 代表管理端已经构造好的完整上游请求参数。

```js
// 从 src/routes/client-api.mjs 引用时的相对路径
import { createRelayAdapter } from '../../examples/image-relay/adapter.mjs'

const relay = createRelayAdapter(process.env.IMAGE_RELAY_CONFIG)

// 在原路由完成鉴权、预检、模型转换、超时和证明字段准备之后
// 将原来的 await fetch(upstreamUrl, init) 单点替换为下行
const upstream = await relay.request(req, context, upstreamUrl, init)

// 后面继续使用原来的响应校验、转发和结算代码
```

仅设置管理端进程的 `IMAGE_RELAY_CONFIG` 指向配置绝对路径。保留原有 `signal`、`redirect: 'error'`、JSON 字符串和请求头。不要在外层捕获任何失败后再次调用 fetch。其他供应商协议、未知请求头、图片生成、音频和纯文本保持原路径。示例识别桌面会话里 `messages[].content[]` 的内嵌 Base64 图片，支持 PNG、JPEG、GIF、WebP。不会主动下载图片链接。

按站点实际目录调整开关路径。默认无 `active` 文件，创建后连续两次健康通过才加速。创建 `pause` 或移除 `active` 可以停用新请求的分流。人工暂停期间保留 `pause`，否则管理脚本可能误开。

```bash
# 首次启用
touch /var/lib/image-relay/active
# 暂停
touch /var/lib/image-relay/pause
# 确认允许恢复时
rm -f /var/lib/image-relay/pause
```

### 故障、缓存与日志

- [缓存与还原](../examples/image-relay/codec.mjs)按站点、组织、渠道、上游地址、用户、会话、模型划分范围。默认 128 MiB、最多 2048 项。每张图片自写入或最近一次命中起闲置 6 小时过期，容量不足时先淘汰最久未用项。进程重启会清空内存。多节点需要同一会话稳定落到同一节点。
- [查询逻辑](../examples/image-relay/cloud.mjs)首次等 4.5 秒。瞬时连接错误、超时或部分 5xx 响应允许等待 100 毫秒后换连接再查一次，第二次最多 1.8 秒。取消、身份校验失败和限流不会触发这次重试。
- 查询尚未发起模型调用，失败可回原渠道。节点明确确认缓存缺失且未发给供应商时，可补发缺图。模型调用已发出且结果未知时，报告 `RELAY_RESULT_UNKNOWN`，保留对账线索，禁止自动重放。中途流断开也不重发。
- 用随机 `id` 关联管理端 `RELAY` 和节点 `EDGE` 日志。看 `probeAttempts`、`probeMs`、`stage`、`code` 区分 DNS、连接、TLS、等待响应和校验。用 `images`、`hits`、`renewed`、`ttlMs` 检查续期。用 `bytes`、`wire` 对比逻辑请求与节点载荷，后者不含全部网络协议开销。用 `edgeReceiveMs`、`restoreMs`、`providerMs` 区分传输、还原及等待上游响应头。
- 观察连续失败、已回退、恢复、结果未知和进程重启等事件。接入自己的告警渠道，按故障合并通知。示例提供状态与日志，未配置运营方的通知地址。

## 升级验收与回退清单

1. 文件变化先关闭候选分流，待部署稳定后按新版本重建。以版本摘要识别变更，以接口和行为测试决定能否恢复。避免依赖源码固定行号或手工批准每个版本。
2. 用模拟账号验证未登录、无项目权限、余额不足时上游调用为零。检查 JSON、SSE、取消、缺用量、供应商失败和重复结算。核对认证、账务、原渠道以及候选实例的健康状态。
3. 使用获准的合成图片，在同一用户、渠道、会话和模型下先发 4 张，再增加到 8 张、12 张，最后只追加一句话。容量足够时应依次命中 0、4、8、12 张。换用户或会话检查隔离。核对还原字节、请求次数和结算流水。真实模型会产生费用。
4. 测试节点不可用、单次超时、连续超时和供应商已接收但响应断开。确认未产生重复模型请求。验证失败保持原渠道并通知维护者，修复后重新验证，连续健康且无人工暂停才能开放。
5. 若管理端升级改变路由、证明协议、鉴权或账务约定，先停用接入，保留原管理端。节点故障回退只能保障原渠道原本可用的请求。
