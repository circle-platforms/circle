// Simplified Chinese for the interface words in the conversation files. English is the key.
export const conversation: Record<string, string> = {
  'send through here': '发送到此条',
  'up to 10 messages can be queued': '最多可排队 10 条消息',
  'no queued messages': '没有排队的消息',
  'no goal': '没有目标',
  'no session loops': '此会话没有循环',
  'goal active': '目标执行中',
  'goal paused': '目标已暂停',
  'goal complete': '目标已完成',
  'goal impossible': '目标无法达成',
  'goal cleared': '目标已清除',
  'goal unreadable': '目标无法读取',
  'unreadable goal cleared': '已清除无法读取的目标',
  unreadable: '无法读取',
  goal: '目标',
  loops: '循环',
  'active (goal)': '执行中',
  pause: '暂停',
  resume: '继续',
  'edit (goal)': '修改',
  'raise budget…': '提高预算…',
  'pause goal': '暂停目标',
  'resume goal': '继续目标',
  'edit goal': '修改目标',
  'goal actions': '目标操作',
  'token budget': 'token 预算',
  'a goal cannot be empty': '目标不能为空',
  'a budget is a whole number of tokens': '预算须为正整数，单位为 token',
  'the goal has used that many tokens already':
    '目标已用掉这么多 token，请填更大的数',
  'the goal has changed meanwhile': '目标刚刚有变化，请查看后再操作',
  'the goal was changed meanwhile': '修改期间目标已有变化',
  'the goal is active again; pause it to save your edit':
    '目标已继续执行。暂停后才能保存修改',
  'the goal is gone; your edit is preserved': '目标已不存在；修改内容仍保留',
  'another goal took its place; your edit is preserved':
    '已换成另一个目标；修改内容仍保留',
  'loop active': '循环执行中',
  '{n} loops active': '{n} 个循环执行中',
  'next {time}': '下次 {time}',
  'replaced the paused goal': '已替换暂停的目标',
  'goal paused by the model': '模型已暂停目标',
  'goal resumed by the model': '模型已继续目标',
  'goal changed by the model': '模型已修改目标',
  'ended by its own limit': '已达到目标自带的上限',
  'last review': '最近一次复核',
  'you paused it': '已手动暂停',
  'the model paused it at your request': '模型已按要求暂停',
  'you stopped it': '已手动停止',
  'Circle was closed': 'Circle 已关闭',
  'Circle ended unexpectedly': 'Circle 意外停止',
  'this conversation is back · the goal goes on': '会话已取回，目标接着执行',
  'Circle ended unexpectedly and started again · the goal goes on':
    'Circle 意外停止后已重新启动，目标接着执行',
  'you left the conversation': '已离开此会话',
  'you went to another branch of the conversation': '已换到会话的另一条分支',
  '3 turns in a row without a successful tool call':
    '连续 3 轮没有成功的工具调用',
  'a goal is active · /goal pause or /goal clear first':
    '目标正在执行。请先输入 /goal pause 或 /goal clear',
  'a goal is active · /goal pause first': '目标正在执行。请先输入 /goal pause',
  'the goal is active': '目标正在执行',
  'out of budget · /goal edit --budget N':
    '预算已用完。输入 /goal edit --budget 数量 提高预算',
  '/goal OBJECTIVE': '/goal 目标',
  '/goal edit --budget N': '/goal edit --budget 数量',
  'no goal · /goal OBJECTIVE': '没有目标。输入 /goal 目标 来设定',
  'the goal has ended · /goal OBJECTIVE':
    '目标已结束。输入 /goal 目标 来设定新的目标',
  'over 8,000 characters · put the rest in a file, name it with @':
    '目标最多 8,000 个字符。请把其余内容放进文件，再用 @ 引用',
  'a goal that starts with a control word needs -- · /goal -- OBJECTIVE':
    '以控制词开头的目标需要加 --：/goal -- 目标',
  'a loop is active · /loop stop ID first':
    '循环正在运行。请先输入 /loop stop ID',
  'a hook stopped the turn': '钩子结束了这一轮',
  'paused in an earlier version of Circle': '在旧版 Circle 中暂停',
  'review failed': '复核失败',
  'choosing the next time failed': '选择下次执行时间失败',
  'invalid goal review': '模型返回的目标复核结果无效',
  'the review could not be read, so the goal goes on':
    '这次复核的结果读不出来，目标接着执行',
  '3 reviews in a row could not be read': '连续 3 次复核的结果都读不出来',
  '/goal resume goes on with it': '输入 /goal resume 继续',
  'waits for {job}': '在等后台任务 {job}',
  'waits for {job} and {more} more': '在等后台任务 {job}，另有 {more} 个',
  'next look {time}': '{time} 再看一次',
  'tries again {time}': '{time} 再试',
  'invalid loop interval': '模型返回的下次执行间隔无效',
  'usage: /goal --budget TOKENS OBJECTIVE': '用法：/goal --budget 数量 目标',
  'usage: /goal edit [--budget TOKENS|none] [OBJECTIVE]':
    '用法：/goal edit [--budget 数量|none] [目标]',
  'usage: /loop [INTERVAL] PROMPT': '用法：/loop [间隔] 提示',
  'unknown loop · /loop lists this session’s loops':
    '找不到这个循环。输入 /loop 查看当前会话的循环。',
  'every: at least 1m': '循环间隔至少为 1 分钟',
  'every: at most 365d': '循环间隔最多为 365 天',
  'every: give a number and a unit, like 15m, 3h or 2d':
    '请输入带单位的间隔，例如 15m、3h 或 2d',
  'queued message changed': '这条排队消息已变化，请查看当前队列',
  'queued messages changed; reopen the message to edit':
    '队列已变化，请重新打开这条消息再编辑',
  'queued message cannot be empty': '排队消息不能为空',
  'session is not writable': '当前会话无法写入',
  'trust the workspace before running Circle': '请先信任工作区，再运行 Circle',
  'next run {time}': '下次执行 {time}',
  'due now': '已到执行时间',
  '{n} seconds': '{n} 秒',
  '{n} minutes': '{n} 分钟',
  '{n} hours': '{n} 小时',
  '{n} days': '{n} 天',
  'List hooks: name, source, event, command and trust':
    '查看钩子的名称、来源、事件、命令和信任状态',
  'Device terminals: open a console, connect a profile, cut one':
    '打开设备终端、连接已保存的配置或断开连接',
  'send queued messages and the draft now': '立即发送排队消息和当前草稿',
  '{turns} turn · {tokens} tokens':
    '已执行 {turns} 轮 · 用量 {tokens} 个 token',
  '{turns} turns · {tokens} tokens':
    '已执行 {turns} 轮 · 用量 {tokens} 个 token',
  'token budget reached': '已达到 token 预算',
  paused: '已暂停',
  complete: '已完成',
  impossible: '无法达成',
  budget: '已达到预算',
  adaptive: '自动调整间隔',
  'loop {id} finished': '循环 {id} 已完成',
  'stopped loop {id}': '已停止循环 {id}',
  'started loop {id} · {prompt}': '已启动循环 {id} · {prompt}',
  'recorded in preview': '已在预览中记录',
  'Manage queued messages': '管理排队消息',
  'Work toward a completion condition': '持续执行直到满足目标条件',
  'Repeat a prompt in this session': '在当前会话中按间隔重复执行一条提示',
  'jump to message: {text}': '跳到消息：{text}',
  'queued messages': '排队消息',
  '{n} message queued': '{n} 条消息排队中',
  '{n} messages queued': '{n} 条消息排队中',
  'queued message actions': '排队消息操作',
  'remove queued message': '移除这条消息',
  'clear all': '全部清除',
  'waiting for runtime connection': '等待连接运行时中',
  'connection settings': '连接设置…',
  hook: '钩子',
  'hook denied {tool}': '钩子拒绝了 {tool}',
  'hook asked {tool}': '钩子要求确认 {tool}',
  'hook allowed {tool}': '钩子允许了 {tool}',
  'hook {name}': '钩子 {name}',
  'hook blocked stop': '钩子阻止了结束',
  'hook stop limit reached': '钩子已达到阻止上限',
  'hook failed': '钩子失败',
  'hook output is not JSON': '钩子输出不是合法 JSON',
  'hook exited {code}': '钩子退出码 {code}',
  'hooks active · {count}': '钩子已启用 · {count}',
  'project hooks need a trusted folder': '项目钩子需要先信任文件夹',
  'hook timed out after {seconds}s': '钩子运行 {seconds} 秒后超时',
  'hook blocked the message': '钩子拦下了这条消息',
  'hook blocked the compaction': '钩子阻止了压缩',
  'hook stopped the turn': '钩子结束了这一轮',
  'project hooks need approval': '项目钩子需要批准',
  'approve these hooks': '批准这些钩子',
  'with screenshot': '附带截图',
  'Hook denied this call:': '钩子拒绝了此次调用：',
  'Hook asked before this call:': '钩子在调用前要求确认：',
  'Hook allowed this call.': '钩子允许了此次调用。',
  'Hook session_start output:': '钩子会话开始输出：',
  'Hook output ({name}):': '钩子输出（{name}）：',
  "Hook changed this call's input ({name}), and it cannot run:":
    '钩子改写了此次调用的输入（{name}），改写后无法运行：',
  'stopping work before deletion…': '正在停止任务以便删除…',
  'open in another terminal; view only': '已在其他终端打开，仅可查看',
  'this session is open in another terminal. Close it there to continue, or copy it with circle --fork {id}':
    '这个会话已在其他终端打开。请在那边关掉它再继续，或者用 circle --fork {id} 复制一份',
  'no model connected': '未连接模型',
  // the heading and the session actions
  'find in conversation': '在对话中查找',
  'session tree': '会话树',
  'session actions': '会话操作',
  rename: '重命名',
  fork: '分叉',
  clone: '克隆',
  'undo on screen': '撤销（仅界面）',
  'redo on screen': '重做（仅界面）',
  'compact context': '压缩上下文',
  export: '导出',
  'share locally': '本地分享',
  // finding in the conversation
  'find text': '查找文本',
  'type to search': '输入以搜索',
  'next match': '下一个匹配',
  'close find': '关闭查找',
  // the transcript
  'what are we working on?': '我们要做什么？',
  'work without a project': '不在项目中工作',
  'what should we build in {name}?': '准备在 {name} 中做什么？',
  'search projects': '搜索项目',
  'no matching projects': '没有匹配的项目',
  'no project': '无项目',
  'choose a project': '选择项目',
  'starting branch': '起始分支',
  'search branches': '搜索分支',
  'no local branches': '没有本地分支',
  'no matching branches': '没有匹配的分支',
  'no other worktrees': '没有其他工作树',
  'could not load branches': '无法读取分支',
  'could not load worktrees': '无法读取工作树',
  you: '我',
  thinking: '思考',
  'thinking {time}': '思考 {time}',
  'cache N/A': '缓存不可用',
  'cost N/A': '费用不可用',
  'N/A': '未报告',
  'local conversation paused · remote state unverified':
    '本地对话已暂停 · 远端状态未确认',
  'model returned an empty response': '模型返回了空响应',
  'model output limit reached; response incomplete':
    '模型达到输出上限，响应未完成',
  'model context window exhausted; response incomplete':
    '模型上下文已满，响应未完成',
  'merging {done}/{total}': '正在合并 {done}/{total}',
  'compacted · ~{before} → ~{after} · {n} messages':
    '已压缩 · ~{before} → ~{after} · {n} 条消息',
  'auto-compacted · ~{before} → ~{after} · {n} messages':
    '已自动压缩 · ~{before} → ~{after} · {n} 条消息',
  'compaction interrupted; completed parts saved':
    '压缩已中断，已完成的部分已保存',
  'compaction recovery budget exhausted': '压缩恢复次数已用尽',
  'summary did not complete': '摘要未完成',
  'compaction failed: {message}': '压缩失败：{message}',
  compacting: '正在压缩',
  'compaction progress': '压缩进度',
  'compacting {done}/{total}': '正在压缩 {done}/{total}',
  'recovering {done}/{total}': '正在恢复 {done}/{total}',
  'some usage unreported': '部分用量未返回',
  'request does not fit the model context budget': '请求无法放入模型上下文预算',
  'requested output exceeds the model output limit':
    '请求的输出额度超过模型上限',
  'requested output exceeds the endpoint limit': '请求的输出额度超过接口上限',
  'model context leaves no room for a usable summary':
    '模型上下文没有足够空间生成可用摘要',
  'model context cannot fit the summary instructions and one history fragment':
    '模型上下文无法容纳摘要指令和一段会话记录',
  'model context cannot fit the summary instructions':
    '模型上下文无法容纳摘要指令',
  'summary did not shrink to its target': '摘要未缩减到目标长度',
  'summary attempted to call a tool': '摘要响应尝试调用工具',
  'summary was empty': '摘要为空',
  'conversation changed during compaction': '压缩期间会话发生变化',
  'summary boundary is no longer on the active branch':
    '摘要边界已不在当前分支',
  'summary history does not match raw conversation': '摘要记录与原始会话不一致',
  'session changed in another process': '会话已被其他进程更改',
  'model response ended without a complete finish signal':
    '模型响应缺少完整的结束信号',
  'model response was filtered': '模型响应被过滤',
  'model response paused before completion': '模型响应尚未完成便暂停',
  'model response ended with an unknown finish reason':
    '模型响应的结束原因未知',
  'model response stopped after repeating; response incomplete':
    '模型因重复输出而停止，响应未完成',
  // the plan and the queue
  'toggle plan': '展开或收起计划',
  'plan steps': '计划步骤',
  'plan completed · {n} steps': '计划已完成 · {n} 个步骤',
  '✖ the turn failed': '✖ 这一轮失败了',
  '✖ another Circle took this conversation over · its turn and its background jobs stopped here':
    '✖ 另一个 Circle 接管了这个会话 · 这里正在执行的一轮和后台任务已停止',
  // a finished job's notice that waits for the next message
  'waits for your message': '等待下一条消息',
  'waits for your message after {n} turn started by jobs':
    '由任务触发 {n} 轮后，等待下一条消息',
  'waits for your message after {n} turns in a row started by jobs':
    '已连续由任务触发 {n} 轮，等待下一条消息',
  // what the core says of OpenCode (src/model/opencode-text.ts)
  'OpenCode did not accept this key: make one at {page}, under API keys.':
    'OpenCode 不接受这个密钥。请在 {page} 的 API keys 页创建一个。',
  'OpenCode refused this: {reason}': 'OpenCode 拒绝了这次请求：{reason}',
  'OpenCode wants a balance for this: see {page}.':
    'OpenCode 要求有余额才能用，请到 {page} 查看。',
  'This key has a character that no key has: copy it whole from {page}, under API keys.':
    '这个密钥里有密钥不会有的字符。请从 {page} 的 API keys 页完整复制。',
  'This key has no OpenCode Go plan: subscribe at {page}, or connect with OpenCode pay as you go.':
    '这个密钥没有 OpenCode Go 套餐。请在 {page} 订阅，或改用“OpenCode · pay as you go”连接。',
  'OpenCode Go does not take this key: {reason} · subscribe at {page}, or connect with OpenCode pay as you go.':
    'OpenCode Go 不接受这个密钥：{reason} 请在 {page} 订阅，或改用“OpenCode · pay as you go”连接。',
  'OpenCode does not let this key use the service: see {page}.':
    'OpenCode 不允许这个密钥使用该服务，详见 {page}。',
  'OpenCode does not let this key use the service: {reason}':
    'OpenCode 不允许这个密钥使用该服务：{reason}',
  'OpenCode does not let this key use the service.':
    'OpenCode 不允许这个密钥使用该服务。',
  'OpenCode does not let this key use {model}: {reason}':
    'OpenCode 不允许这个密钥使用 {model}：{reason}',
  'OpenCode does not let this key use {model}.':
    'OpenCode 不允许这个密钥使用 {model}。',
  'OpenCode did not answer within {n} seconds.':
    'OpenCode 在 {n} 秒内没有回应。',
  'OpenCode could not be asked.': '没有连上 OpenCode。',
  'OpenCode did not say what this key may use. Check the address, or try again later.':
    'OpenCode 没有说明这个密钥可以使用什么。请检查地址，或稍后再试。',
  'OpenCode did not say what is used (http {status}).':
    'OpenCode 没有给出用量（http {status}）。',
  'OpenCode did not list its models (http {status}).':
    'OpenCode 没有列出模型（http {status}）。',
  'OpenCode listed no model to talk to.': 'OpenCode 没有列出可以对话的模型。',
  "This address did not answer with OpenCode's model list. Check the address, and whether your network asks you to sign in.":
    '这个地址返回的不是 OpenCode 的模型列表。请检查地址，以及所在网络是否要求先登录。',
  "Only OpenCode's own client may use {model} · /models lists the others":
    '{model} 只能在 OpenCode 自己的客户端中使用 · 其他模型见 /models',
  "{model} is no longer in {plan}'s model list · /models lists what it offers":
    '{plan} 的模型列表中已没有 {model} · 可用的模型见 /models',
  "{model} is not in {plan}'s model list · /models lists what it offers":
    '{plan} 的模型列表中没有 {model} · 可用的模型见 /models',
  'Usage limit reached · the 5-hour limit of your {plan} plan · resets {time}':
    '已达到用量限额 · {plan} 套餐的 5 小时限额 · {time} 重置',
  'Usage limit reached · the weekly limit of your {plan} plan · resets {time}':
    '已达到用量限额 · {plan} 套餐的每周限额 · {time} 重置',
  'Usage limit reached · the monthly limit of your {plan} plan · resets {time}':
    '已达到用量限额 · {plan} 套餐的每月限额 · {time} 重置',
  'Usage limit reached · the 5-hour limit of your {plan} plan':
    '已达到用量限额 · {plan} 套餐的 5 小时限额',
  'Usage limit reached · the weekly limit of your {plan} plan':
    '已达到用量限额 · {plan} 套餐的每周限额',
  'Usage limit reached · the monthly limit of your {plan} plan':
    '已达到用量限额 · {plan} 套餐的每月限额',
  '{model} is not used: the model or the connection was changed while OpenCode was asked for it':
    '没有改用 {model}：查询 OpenCode 期间，模型或连接已更改',
  'OpenCode now serves {model} over {api} ({was} before) · reasoning of earlier answers is not sent back':
    'OpenCode 现在通过 {api} 提供 {model}（之前是 {was}）· 之前回答的思考内容不再发回',
  'the list of {time} · {reason}': '{time} 的列表 · {reason}',
  'saved connection changed in another Circle runtime; reconnect before continuing':
    '保存的连接已在另一个 Circle 中更改，请重新连接后再继续',
  'trains on what it is sent': '会用收到的内容训练',
  'not in every region': '部分地区不可用',
  beta: '测试版',
  'folder {path} is gone: it was deleted, renamed or moved':
    '文件夹 {path} 已不存在：被删除、改名或搬走了',
  '{path} is not a folder any more: a file has its name':
    '{path} 已不是文件夹：现在是一个同名文件',
  'folder {path} cannot be opened: permission denied':
    '文件夹 {path} 打不开：没有权限',
  '{path} leads to another folder now': '{path} 现在指向另一个文件夹',
  'this conversation does not go on there': '此会话不会在那里继续',
  'commands cannot run until the folder is back': '文件夹恢复之前不能运行命令',
  'archived conversation · read only': '已归档对话 · 只读',
  'restore conversation': '恢复对话',
  // the composer
  'input completions': '输入补全',
  message: '消息',
  'ask anything, or describe a change…': '问任何问题，或描述一个改动…',
  'attach files': '附加文件…',
  'pause conversation': '暂停对话',
  'resume conversation': '继续对话',
  'send message': '发送消息',
  '{name} is over 20 MB': '{name} 超过 20 MB',
  picture: '图片',
  'host request recorded; no process changed':
    '已记录宿主请求；没有改动任何进程',
  'background request recorded; no process was changed':
    '已记录后台运行请求；没有改动任何进程',
};
