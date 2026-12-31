# 企业微信私人聊天适配器

同一个企业机器人服务所有已绑定的用户。智能机器人使用官方长连接 SDK；自建应用是可选的，它负责扫码身份，并把机器人收到的发件人编号换成企业用户的 userid。有自建应用时，用户在 Hub 设置页先用本人账号发起绑定，登录回调路径为 `/console/identity/callback`。

没有自建应用时，Hub 下发的 `configure` 帧不带 `identity`（省略或为 `null`）：适配器不构造企业应用，不为查发件人去访问企业微信的企业接口（不取 `gettoken`，也不换 `openuserid_to_userid`），把单聊帧里的发件人 `from.userid` 原样作为主体（`subject`）发给 Hub，向用户发消息也直接用这个编号。`identity` 给出了却不完整（`tenant`、`application`、`secret` 须都是字符串）的帧会被拒收（`503`），不会被当作没有，已有配置不变。本地库的行按作用域保存：有自建应用时是 `digest([tenant, bot])`，没有时是 `digest([bot])`，两个数组长度不同，序列化结果永不相等，一种模式的行不会被当作另一种的。这时用户的账号靠绑定码绑定：用户给机器人发一条消息，机器人回一个绑定码，用户在控制台“设置 › 个人设置 › 企业微信”填写。适配器不区分有无自建应用：只要 Hub 对 `inbound` 回 `CHANNEL_IDENTITY_UNBOUND`，就按下面处理。

绑定码（通道操作 `bind-code`）：Hub 对 `inbound`（任何一批：文本或带文件）回 `403`，响应体的 `code` 字段为 `CHANNEL_IDENTITY_UNBOUND`（只读这个已登记的代码，不看文字）时，适配器向同一通道入口（认证同其他操作）发 `{"action":"bind-code","subject":<主体>}`，按回应处理：

- `200` 且体为 `{"code":<字符串>,"expires_at":<ISO 时间>}`：适配器在本地库记下（作用域，主体，发件人），之后 Hub 的 `notify` 找得到这个人；再向发件人发“这个企业微信账号还没有绑定控制台账户。请在控制台“设置 › 个人设置 › 企业微信”填写绑定码 <绑定码>（<分钟数> 分钟内有效）。”，按 `(发件人, 原因)` 5 分钟限频，原因键为 `unbound_code`。分钟数是 `expires_at` 距现在的分钟数向上取整，至少 1。
- `400`（不认识 `bind-code` 的旧 Hub）、体不是上述形状的 `200`，以及其他永久状态：发“消息未送达：这个企业微信账号还没有绑定控制台账户，或绑定的账户已停用。”，同样按 `(发件人, 原因)` 5 分钟限频，原因键为 `403`。
- 网络错误或 `401`/`408`/`429`/`5xx`：按临时故障，整批稍后重试（重试时先再发 `inbound`，再发 `bind-code`）。

不论哪一种，这一批都按永久拒收记为 `failed`（隔离），消息文本不转给任何地方。每条未绑定的消息都会向 Hub 要一次绑定码，通知只按限频发。`403` 的响应体 `code` 不是 `CHANNEL_IDENTITY_UNBOUND`（例如 `CHANNEL_DISABLED`，或体不是 JSON）时不要绑定码，只发各自的拒收说明。用户发来的 6 位数字没有特殊待遇：已绑定用户的照常走 `inbound`，未绑定账号的和别的消息一样得到绑定码。绑定码和消息文本不写入日志。

通道套接字（Hub 向 `<bot-runtime>/channel.sock` 发 `POST /chat`）除 `configure`、`disconnect`、`qr`、`identity` 外还有两个操作：

- `{"action":"status"}`：答 `200`，体为 `{"state":<状态>,"reason"?:<原因>,"errcode"?:<平台错误码>,"since"?:<ISO 时间>}`。状态由官方 SDK 的连接事件得出：`connecting`（刚建立客户端，或 `connected` 事件：套接字已开，平台还没认下机器人）、`connected`（`authenticated`）、`refused`（`error`，消息以 `Authentication failed` 开头，或 `WSAuthFailureError`，代码 `WS_AUTH_FAILURE_EXHAUSTED`；消息末尾 `(code: N)` 的 `N` 记为 `errcode`）、`kicked`（`event.disconnected_event`，或原因说有新连接建立的 `disconnected`；SDK 此后不再重连）、`reconnecting`（`reconnecting`）、`disconnected`（其他原因的 `disconnected`）、`failed`（`error`，`WSReconnectExhaustedError`，SDK 放弃重连）。`refused`、`kicked`、`failed` 之后同一连接上的 `disconnected` 不改变状态，状态留着结束连接的原因。`reason` 是 SDK 自己的话（`reconnecting` 的是 `attempt <次数>`），经 `sanitizeLogError` 脱敏（通道令牌、Bot 密钥和应用密钥不会出现）；`since` 是状态最近一次改变的时间（ISO 时间）。没有 `configure` 过（或已 `disconnect`）时答 `{"state":"not_configured"}`。只有 `connected` 时适配器才向用户发消息。
- `{"action":"notify","subject":<主体>,"code":"bound","member":<用户名>}`：向这个人发“已绑定控制台账户 <member>。”。发给本地库为这个主体记下的发件人（发绑定码时记的），没有就发给主体本身。不受 5 分钟限频。答 `200 {"sent":true}`；没连上或发送失败时答 `200 {"sent":false}`，并记警告日志（不含密钥）。`code` 不是 `bound` 的答 `400 {}`。

使用 Node 24，在此目录按锁文件运行 `npm ci`。以服务账户启动 `node adapter.ts <Hub 数据目录的 bot-runtime 子目录>`。匹配版本的 Circle 宿主运行 `circle remote-bot <同一子目录>`。目录权限为 0700。两个进程分别持有私有套接字；配置和模型密钥由 Hub 的密钥库管理。部署的服务管理器须保持两个进程常驻。

管理员在设置页分别保存模型、私聊机器人，以及可选的自建应用。适配器访问 Hub 的地址使用部署的 HTTPS 来源，临时本地测试可用回环 HTTP。保存通道后处于停用状态，管理员启动后才持有该 Bot ID 的长连接。正式替换前须核对原连接持有者、已受理的任务和所有业务验收结果。

每个单聊输入按 Bot ID、用户与平台消息编号去重，并按同一发件人的批次元顺序（FIFO）投递至 Hub。文件和随后的说明在同一批输入中提交；若文本超过 16000 字符或附件超过 8 个（Hub 入站协议上限），入站解析不再拒收，而是由适配器自动拆分为顺序批次投递，每个分块按 `<platformId>:<序号>` 生成确定性请求标识；媒体地址非 `https:` 的单聊帧会记录日志并按 `(发件人, 原因)` 5 分钟限频发送中文拒收说明，不再静默丢弃。入站媒体下载默认仅允许 `DEFAULT_WECOM_MEDIA_HOSTS`（`qyapi.weixin.qq.com`、`wwcdn.weixin.qq.com`、`wework.qpic.cn`、`wx.qlogo.cn`）且禁止重定向；该默认主机列表来源状态为**未知**（尚未在真实企业微信长连接回调帧中实测检查，可通过 `serveChannel` 选项 `mediaHosts`、环境变量 `CIRCLE_WECOM_MEDIA_HOSTS`、`configure` 帧 `mediaHosts` 或 `ChannelSession` 构造参数 `mediaHosts` 覆盖）。入站媒体在下载和写入本地暂存前会先确定主体（有自建应用时核对企业用户身份，没有时就是发件人编号本身）并请求 Hub `authorize`；若身份解析或 `authorize` 返回永久拒收（如 `403`），适配器不会发起媒体下载或写入本地暂存；仅当 `authorize` 通过或因临时故障（网络错误或 `401`/`408`/`429`/`5xx`）无法取得结果时，才在暂存限额内下载与解密并落盘至本地 `<bot-runtime>/staging/<sha256>`（`0700` 目录内 `0600` 文件），并在临时故障期间保留批次附件引用，待恢复后从本地暂存重传；仅在企业微信媒体下载/解密失败、超出显式配置的暂存上限或 Hub 永久拒收（`400`/`403`/`413`/`422`）时丢弃附件并追加未接收提示。本地暂存默认不设上限或过期清理（可通过 `serveChannel` 选项显式配置：`maxStagingBytes`、`maxStagingFiles`、`maxSenderStagingBytes`、`maxStagingAgeMs`，默认均为 `Infinity`）；全局字节数与文件数按 `sha256` 去重统计（含活跃批次与在途下载），单发件人字节数按该发件人活跃批次与在途下载累计，显式配置且超限时拒绝新暂存并按 5 分钟窗口向发件人发送限频中文提示。活跃批次超过显式配置的 `maxStagingAgeMs` 保留时间后会在刷新时清除附件、立即清理过期暂存文件并向发件人发送超时提示。暂存清理会在引用它的全部批次进入终态或过期清理后再删除对应文件，且会为正在写入的 `.part` 临时文件保留 15 分钟保护窗口。Hub 文件传输总超时为 `900s`（`900000` 毫秒），同时设有无进展停滞超时 `transferStallTimeoutMs`（默认 `30s` / `30000` 毫秒，可通过 `serveChannel` 选项 `transferStallTimeoutMs` 配置）：分块上传或读取响应期间若超过该时间无字节进展即中止并按临时故障重试。企业微信身份查询临时故障（HTTP `408`/`429`/`5xx` 或 `-1`/`45009`/`45011`/`45033`/`42001`/`40014`/`42007`）与 Hub 临时不可达（网络错误或 `401`/`408`/`429`/`5xx`）均仅计入 `transient_attempts` 并按指数退避（上限 60 秒）持续重试，不占用非临时故障的 5 次隔离上限；同一批次相同错误原因的重试警告按 5 分钟窗口限频；被永久拒收或非临时故障连续失败 5 次时记为 `failed`、记录日志并尽力向用户发送中文说明（按 `(发件人, 原因)` 5 分钟限频；发送失败时记录警告日志）。

主动私聊发送先在宿主占用一条待送达消息，再向 SDK 请求发送。缺少确认时保留送达未知，重启后不会自动重发。在 Hub 核实绑定并检查账号仍然启用后才返回收件人和内容。对宿主发出的 `notice` 事件，适配器先验证 `verifyDeliveryIntent(item)`，再按提示码转换为简体中文提示。需要审批的提示带着宿主写明的审批编号和会话编号，可以跨多行（命令常常如此），宿主问的话里固定的字样（运行命令、信任主机密钥、使用已保存的密码、连接 `.mcp.json` 里的服务器、会带入已保存的密钥）说成中文，工具名、命令、密钥名、设备地址和服务器名原样保留，认不出的话（旧宿主的）原样显示（`approval-text.ts`，与宿主的 `src/remote_bot_approval.ts` 同步，测试用宿主的句子核对）；用户回复“1”“2”“3”（或同意、始终同意、拒绝）后，适配器向 Hub 通道入口发 `decide`（`conversation`、`interactionId` 和 `allow_once`、`allow_session` 或 `deny`），Hub 按用户的绑定转给宿主；没有会话编号的审批提示回答不了，按已失效处理。群帧在下载附件或查询用户前即被忽略。

宿主的进度提示和停止提示（`reply_progress`、`reply_stopped`）把每一步写作 `工具名` 或 `工具名 (服务器)`。适配器把它说成用户看得懂的话，不显示工具名：`list_nodes`、`read_reference`、`search_knowledge`、`resolve_reference`、`list_builds`、`list_calls`、`get_booking_documents` 是“查阅手册”，`list_packs` 是“查看可用的工作流”，`start_run` 是“启动工作流”，`submit_result` 是“提交结果”，`get_operation` 是“查询状态”，`upload_file` 是“上传文件”，服务器名为 `Hub-<id>`（Hub 托管的组件）的任何工具是“使用测试环境”，`grep`、`glob`、`read_file`、`list_dir`、`ls`、`search_files` 是“查找资料”，`write_file`、`edit_file`、`apply_patch`、`write` 是“整理结果”，`bash`、`shell`、`run_command`、`exec`、`execute` 是“执行命令”，`web_search`、`web_fetch`、`fetch`、`websearch`、`webfetch` 是“查找网上资料”（`execute`、`websearch`、`webfetch` 是 Circle 自己的工具名），宿主自己的步骤“preparing workspace”“running turn”仍是“准备工作区”“生成回答”，其余都是“处理中”。已完成和未成功的步骤按这个主张合并：按第一次出现的顺序，用“、”连接，出现不止一次的写“<主张> <n> 次”。进度提示写作“仍在处理（正在<当前步骤>；已完成：…；未成功：…）。”，没有当前步骤时省去第一段，三段都没有时是“仍在处理，请稍候。”；停止提示写作“已停止回复（停在步骤“<当前步骤>”，已完成：…，未成功：…）。”。宿主发的英文原文不变，变的只是适配器这一侧的中文。

验证范围说明：

- `npm test`（`adapter.test.ts`）使用合成企业身份、合成 WebSocket 帧与模拟 fetch，覆盖协议去重、通知本地化、重试与告警限频、隔离与 FIFO 顺序、凭证刷新与脱敏、媒体限流与先鉴权后暂存、暂存配额与过期清理及文件传输停滞超时，以及没有自建应用时的主体与作用域、`configure` 帧的 `identity` 检查、绑定码流程（发码并记下发件人、发码失败时的未绑定说明、临时故障重试、限频、只认已登记代码的 `403`、文本和带文件的批次）、`status` 的状态推导、`notify`，以及进度提示的主张与合并。
- `npm run test:paired`（自包含模拟 Hub 回环）验证官方 `@wecom/aibot-node-sdk` 的 `WSClient`、Circle `RemoteBot` 宿主与模拟 Hub 路由（含单聊消息、`帮助` 中文提示、加密入站附件与出站附件回传、已停用账号拒收）。
- `node test-paired.mjs <Hub 源码目录>` 在上述基础上连接真实 Hub 服务与 PostgreSQL，额外检查 Hub `member-notification-intent@1` / `member-notification-receipt@1` 持久化、用户读写隔离及 `channel-staging` 晋升与清理。以上检查均可重复执行，无需真实租户凭据。

发送适配器核对 Hub 登记的载荷 SHA-256 和长度。确认记录包含平台应答编号摘要和返回码。客户端显示平台确认或送达未知。用户实际阅读需要单独的现场证据。
