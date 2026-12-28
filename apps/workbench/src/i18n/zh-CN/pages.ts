// Simplified Chinese for the interface words in the pages files. English is the key.
export const pages: Record<string, string> = {
  // the settings dialog
  general: '通用',
  capabilities: '能力',
  'workspace & git': '工作区与 Git',
  'permissions & safety': '权限与安全',
  'models & connection': '模型与连接',
  shortcuts: '快捷键',
  'about & updates': '关于与更新',
  'file access': '文件访问',
  'variables & secrets': '变量与密钥',
  'launch options': '启动选项',
  'launch arguments': '启动参数',
  'save launch draft': '保存启动草稿',
  'launch draft saved; no process started': '启动草稿已保存，未启动进程',
  'browser layout preview': '浏览器布局预览',
  'this browser only': '仅此浏览器',
  'update check requires the desktop application': '检查更新需要桌面应用',
  'pull requests': '拉取请求',
  'defaults for new sessions': '新会话的默认值',
  'change it with “save as default” below': '用下面的“设为默认”来更改',
  'credit Circle in commits and pull requests': '在提交和 PR 中署名 Circle',
  'Theme, text size, code font and language for this window.':
    '此窗口的主题、文字大小、代码字体和语言。',
  'How a session starts, and what a double Esc does.':
    '会话如何开始，以及连按两次 Esc 的作用。',
  'Keys for the window and for the message box.': '窗口和消息框的按键。',
  'The version, and whether Circle looks for a newer one.':
    '当前版本，以及 Circle 是否检查新版本。',
  'The folder Circle starts in, and the folders it trusts.':
    'Circle 启动时所在的文件夹，以及它信任的文件夹。',
  'Whether the commits and pull requests Circle makes credit Circle.':
    'Circle 创建的提交和 PR 是否署名 Circle。',
  'When enabled in a Git repository, Circle asks the model to credit Circle in commits and pull requests. The commit author follows your attribution settings.':
    '在 Git 仓库中启用后，Circle 会要求模型在提交和 PR 中署名 Circle。提交作者取决于署名设置。',
  'Files a session may read outside a project, and name-based protections for sensitive files.':
    '会话可以读取的项目外文件，以及基于文件名的敏感文件保护。',
  'Values you name once and use in a tool call as %NAME%.':
    '只命名一次，之后在工具调用里写成 %NAME% 使用的值。',
  'How Circle trusts a server before it sends anything.':
    'Circle 在发送任何内容之前如何信任一台服务器。',
  'Separate programs Circle connects to over MCP, and the tools they offer.':
    'Circle 通过 MCP 连接的独立程序，以及它们提供的工具。',
  hooks: '钩子',
  'no hooks': '没有钩子',
  'Hooks run shell commands you configured. A deny overrides every approval mode, including auto.':
    '钩子运行已配置的终端命令。拒绝优先于所有审批模式，包括自动模式。',
  'Project hooks are not running until this folder is trusted.':
    '在信任此文件夹之前，项目钩子不会运行。',
  'Hooks are off: disableAllHooks is set.':
    '钩子已关闭：设置了 disableAllHooks。',
  'Hooks are written under hooks in settings.json, in a pack, or in a skill. A skill hook runs after that skill is loaded in this session.':
    '钩子写在 settings.json 的 hooks 下、包里或技能里。技能自带的钩子在本次会话加载该技能之后才运行。',
  'project, local': '项目（本地）',
  pack: '包',
  'blocks on failure': '出错时拦下',
  'waits for the skill': '等待加载技能中',
  'search settings': '搜索设置',
  'settings sections': '设置分组',
  'no matching settings': '没有匹配的设置',
  navigation: '导航',
  'invalid extension setting': '扩展设置无效',
  'saving extension enable request': '正在保存启用请求',
  'saving extension disable request': '正在保存停用请求',
  'enabling extension': '正在启用扩展',
  'disabling extension': '正在停用扩展',
  'extension setting saved; reload required': '扩展设置已保存，需要重新加载',
  'preview setting updated; no extension code was loaded':
    '预览设置已更新，未加载扩展代码',
  'extension setting could not be saved': '无法保存扩展设置',
  'extension could not be loaded': '无法加载扩展',
  'extension enabled': '扩展已启用',
  'extension disabled': '扩展已停用',

  network: '网络',
  'network trust': '网络信任',
  '{n} authority': '{n} 张证书',
  '{n} authorities': '{n} 张证书',
  'proxy enabled': '已启用代理',
  'direct connection': '直接连接',
  'child process bundle': '子进程证书包',
  // page titles
  sessions: '会话',
  models: '模型',
  skills: '技能',
  commands: '命令',
  'mcp servers': 'MCP 服务器',
  extensions: '扩展',
  tools: '工具',
  approvals: '审批',
  settings: '设置',
  'commands & help': '命令与帮助',
  // sessions
  'Reopen a conversation or continue from an earlier point.':
    '重新打开一段对话，或从更早的位置继续。',
  'new session': '新会话',
  'search sessions': '搜索会话',
  'all workspaces': '所有工作区',
  open: '已打开',
  'pin {title}': '置顶 {title}',
  'rename {title}': '重命名 {title}',
  'delete {title}': '删除 {title}',
  // models
  'pause the current conversation before switching models':
    '切换模型前请先暂停当前对话',
  'model selected': '已选择模型',
  'Choose the model and thinking depth for this session.':
    '为这个会话选择模型和思考深度。',
  'models refreshed': '模型已刷新',
  'this endpoint does not provide a model list; enter a model ID manually':
    '这个端点不提供模型列表，请手动输入模型 ID',
  'refresh models': '刷新模型',
  'The endpoint did not list its models ({detail}). Search for the model id below and use it.':
    '端点没有列出它的模型（{detail}）。请在下方搜索模型 ID 并使用它。',
  'Not refreshed: {detail}': '未刷新：{detail}',
  connection: '连接',
  configured: '已配置',
  'not connected': '未连接',
  'no endpoint configured': '未配置端点',
  'search models': '搜索模型',
  'save as default': '设为默认',
  '{size} context': '上下文 {size}',
  'text + image': '文本 + 图片',
  text: '文本',
  current: '当前',
  'include in model cycling': '加入模型轮换',
  'cycle {model}': '轮换 {model}',
  'use model': '使用模型',
  'use “{model}”': '使用“{model}”',
  'thinking depth': '思考深度',
  'Applied to the current session. The connected runtime will report which levels the model accepts.':
    '应用于当前会话。已连接的运行时会告知模型接受哪些级别。',
  usage: '用量',
  'input price': '输入价格',
  'output price': '输出价格',
  'cache usage': '缓存用量',
  source: '来源',
  'sample catalog; no endpoint queried': '示例模型列表；未查询端点',
  // skills
  'Instructions loaded into a conversation when needed.':
    '需要时载入对话的指令。',
  'search skills': '搜索技能',
  'add to session': '添加到会话',
  // commands
  'Reusable prompts from your project, user folders and extensions.':
    '来自项目、用户文件夹和扩展的可复用提示。',
  'new command': '新命令',
  'search commands': '搜索命令',
  'edit template': '编辑模板',
  'command template': '命令模板',
  'saving command template': '正在保存命令模板',
  'save template': '保存模板',
  'Shell snippets remain plain text in this frontend. A connected runtime must expand and execute a custom command.':
    '在这个前端里，shell 片段只是纯文本。自定义命令需要由已连接的运行时展开并执行。',
  'command added to the message draft': '命令已加入消息草稿',
  'insert into draft': '插入草稿',
  // mcp servers
  reconnect: '重新连接',
  'reconnecting {name}': '正在重新连接 {name}',
  'reloading MCP servers': '正在重新加载 MCP 服务器',
  'reloading skills': '正在重新加载技能',
  'reload requested; nothing was loaded': '已请求重新加载；未加载任何内容',
  'Found Hub packs from earlier installs in ~/.agents/skills ({packs}). Desktop now installs packs under the app data folder, so reinstall or move them into Desktop if needed.':
    '在 ~/.agents/skills 中发现早期安装的 Hub 扩展包（{packs}）。桌面端现将扩展包安装于应用数据文件夹，如需使用请在桌面端重新安装或迁移。',
  reload: '重新加载',
  'add server': '添加服务器',
  configure: '配置',
  'enable {name}': '启用 {name}',
  server: '服务器',
  transport: '传输方式',
  command: '命令',
  arguments: '参数',
  url: 'URL',
  status: '状态',
  'input schema': '输入 schema',
  'no tools discovered': '未发现工具',
  'server configuration': '服务器配置',
  'Save in Circle settings. Reload to connect the server.':
    '保存到 Circle 设置中。重新加载后即可连接服务器。',
  'enter a name and a command or URL': '请输入名称，以及命令或 URL',
  'server configuration saved locally': '服务器配置已在本地保存',
  name: '名称',
  'Environment secrets will be supplied by the runtime. This preview does not collect them.':
    '环境变量中的密钥将由运行时提供。这个预览不会收集它们。',
  'save configuration': '保存配置',
  '{n} tool': '{n} 个工具',
  '{n} tools': '{n} 个工具',
  // extensions
  'Runtime tools and interface components have separate lifecycles.':
    '运行时工具和界面组件的生命周期彼此独立。',
  'extension reload recorded; no code was loaded':
    '已记录扩展重新加载请求；没有加载任何代码',
  'reloading extensions': '正在重新加载扩展',
  bundled: '内置',
  'runtime extension {name} is not installed': '运行时扩展 {name} 未安装',
  'runtime extension {name} failed to load': '运行时扩展 {name} 加载失败',
  'runtime extension {name} is {version}, this interface is {interface}':
    '运行时扩展 {name} 的版本是 {version}，这个界面是 {interface}',
  'runtime extension {name} is unversioned, this interface is {interface}':
    '运行时扩展 {name} 没有版本，这个界面是 {interface}',
  'runtime extension {name} is off': '运行时扩展 {name} 已关闭',
  'cannot find module {module}': '找不到模块 {module}',
  'could not load the extension: {error}': '扩展无法加载：{error}',
  'this interface needs the Circle runtime': '这个界面需要 Circle 运行时',
  'runtime extensions': '运行时扩展',
  'interface components': '界面组件',
  '{n} command': '{n} 个命令',
  '{n} commands': '{n} 个命令',
  '{n} event handler': '{n} 个事件处理器',
  '{n} event handlers': '{n} 个事件处理器',
  contributions: '贡献项',
  'registered items': '已注册项',
  'enable {name} interface': '启用 {name} 界面',
  'bundled first-party component · {version}': '内置的第一方组件 · {version}',
  'paired with runtime extension {name} · {version}':
    '与运行时扩展 {name} 配对 · {version}',
  // tools
  "Circle's built-in tools, with inputs and results shown in the conversation.":
    'Circle 的内置工具，输入和结果会显示在对话中。',
  'search tools': '搜索工具',
  'Inputs and results are recorded by Circle and shown in the conversation.':
    '输入和结果由 Circle 记录，并显示在对话中。',
  // approvals
  'Allow rules belong to the current session.': '允许规则只属于当前会话。',
  'read-only': '只读',
  'ask before changes': '修改前询问',
  'preview policy': '预览策略',
  'this session': '本会话',
  revoke: '撤销',
  'no session rules': '没有会话规则',
  'recent decisions': '最近的决定',
  'Preview decisions do not grant permissions to a running agent.':
    '预览中的决定不会给运行中的代理授予权限。',
  // settings
  appearance: '外观',
  theme: '主题',
  light: '浅色',
  dark: '深色',
  'hide thinking in new sessions': '新会话中隐藏思考',
  'show hook allowed notices': '显示钩子放行提示',
  model: '模型',
  'double Esc': '连按两次 Esc',
  'default workspace': '默认工作区',
  folder: '文件夹',
  'change…': '更改…',
  'default workspace changed': '默认工作区已更改',
  'changing the folder does not move your files; the new folder still needs trust':
    '更改文件夹不会移动文件；新文件夹仍需信任',
  'the old default folder {path} keeps its sessions until you delete it by hand':
    '旧的默认文件夹 {path} 仍保留其会话，需要手动删除',
  'workspace trust': '项目信任',
  review: '查看',
  'protected files': '受保护的文件',
  'additional file patterns': '额外的文件模式',
  "Circle's built-in protections remain in force when a runtime is connected.":
    '连接运行时后，Circle 的内置保护依然有效。',
  keyboard: '键盘',
  'view shortcuts': '查看快捷键',
  'keybindings json': '按键绑定 JSON',
  'preview key preferences saved': '预览按键偏好已保存',
  'save key preferences': '保存按键偏好',
  about: '关于',
  version: '版本',
  runtime: '运行时',
  connected: '已连接',
  host: '所在',
  'desktop application': '桌面版',
  data: '数据',
  'Circle desktop data folder': '桌面版的数据文件夹',
  'check for updates': '检查更新',
  'update check requires a connected host': '检查更新需要桌面版',
  'check now': '立即检查',
  // commands and help
  'Every Circle command has a frontend entry point. Runtime actions are recorded as requests.':
    '每个 Circle 命令都有前端入口。运行时操作会记录为请求。',
  'keyboard shortcuts': '快捷键',
  'search built-in commands': '搜索内置命令',
  'Circle documentation': 'Circle 文档',
  'UI controls are local; no runtime effects are implied.':
    '界面控件只在本地生效；不代表会影响运行时。',
  '{amount} per million tokens': '{amount} / 百万 token',
  'models.dev and your settings': 'models.dev 与当前设置',
  'key preferences saved': '按键偏好已保存',
  'open the session tree': '打开会话树',
  'fork the session': '分叉会话',
  nothing: '不做任何事',
  'no skills yet': '还没有技能',
  'Add a folder with a SKILL.md file to .circle/skills in your project. Circle reads it when a session starts.':
    '在项目的 .circle/skills 里放一个含 SKILL.md 的文件夹。Circle 在会话开始时读取它。',
  'no commands yet': '还没有命令',
  'Save a prompt as a Markdown file in .circle/commands in your project, or use new command.':
    '把提示词存成项目 .circle/commands 里的 Markdown 文件，或点“新命令”。',
  'no MCP servers yet': '还没有 MCP 服务器',
  'Add a server to give Circle tools from another program.':
    '添加一个服务器，让 Circle 使用其他程序提供的工具。',
  'no extensions yet': '还没有扩展',
  'Put an extension in .circle/extensions/<name>/ in your project, then reload.':
    '把扩展放进项目的 .circle/extensions/<名称>/，然后重新加载。',
  'Extensions add tools, commands and checks written in JavaScript or TypeScript.':
    '扩展用 JavaScript 或 TypeScript 为 Circle 添加工具、命令和检查。',
  'Type a command in the message box, starting with /.':
    '在消息框里输入以 / 开头的命令。',
  'no decisions in this session yet': '这个会话还没有审批记录',
  'Circle is up to date': 'Circle 已是最新版本',
  'Circle {version} is available': '有新版本 Circle {version}',
  'checking…': '正在检查…',
  'Circle was updated to {version}': 'Circle 已更新到 {version}',
  'downloading Circle {version} · {percent}%':
    '正在下载 Circle {version} · {percent}%',
  'Circle {version} is ready to install': 'Circle {version} 已下载，重启后更新',
  'Circle {version} is downloaded. It is installed once the goals, loops, turns and background jobs have ended and the window has not been used for five minutes, or when you restart now.':
    'Circle {version} 已下载。目标、循环、对话和后台任务都结束，并且五分钟没有人用这个窗口以后，会自动安装；也可以现在重启。',
  'restarting…': '等待重启中…',
  'update failed: {error}': '更新失败：{error}',
  download: '下载',
  update: '更新',
  'restart to update': '重启以更新',
  'try again': '重试',
  'update to {version}': '更新到 {version}',
  'Circle update': 'Circle 更新',
  'Circle {current} is older than {required} required by {source}. Restart Circle after upgrading.':
    '当前 Circle {current} 低于 {source} 要求的最低版本 {required}，升级后需要重启 Circle。',
  'Circle {current} is upgrading to meet minimum required {required} ({source}). Restart Circle once ready.':
    '正在将 Circle {current} 升级至 {source} 要求的最低版本 {required} 以上，准备就绪后需重启 Circle。',
  'update now': '立即更新',
  later: '稍后',
  'opened the release page in your browser': '已在浏览器中打开发布页',
  'open release page': '打开发布页',
  'Quit Circle before replacing it.': '替换前先退出 Circle。',
  'Delete the old Circle-linux folder, then unpack. The archive always creates that folder, so unpacking beside it collides, and unpacking onto the old files drops setuid.':
    '先删除旧的 Circle-linux 文件夹，再解压。压缩包总会解出这个文件夹，放在旁边会撞名，盖在旧文件上会丢掉 setuid。',
  'Circle was updated. Give chrome-sandbox to root again, or it will not start:':
    'Circle 已更新。需要重新把 chrome-sandbox 交给 root，否则无法启动：',
  'Circle was updated to {version}. Give chrome-sandbox to root again, or it will not start:':
    'Circle 已更新到 {version}。需要重新把 chrome-sandbox 交给 root，否则无法启动：',
  'Give chrome-sandbox to root again, or Circle will not start:':
    '需要重新把 chrome-sandbox 交给 root，否则 Circle 无法启动：',
  'Then start Circle.': '然后再启动 Circle。',
  'This copy will quit and replace {folder}. It will not start again until chrome-sandbox belongs to root.':
    'Circle 会退出并替换 {folder}。在 chrome-sandbox 重新属于 root 之前，它不会自己启动。',
  'quit and replace': '退出并替换',
  'downloading {percent}%': '正在下载 {percent}%',
  'reads only': '只读取',
  'changes files': '修改文件',
  'runs commands': '运行命令',
  'may change things': '可能有改动',
  variables: '变量',
  'no variables yet': '还没有变量',
  'no secrets yet': '还没有密钥',
  "Written as Windows writes environment variables: %NAME% in a tool's arguments takes the value when the tool runs. The model also reads the values.":
    '写法同 Windows 环境变量：工具参数里的 %NAME% 在工具执行时换成变量值。模型也能看到这些值。',
  secrets: '密钥',
  'Variables whose values the model never sees: it knows the name, and reads %NAME% wherever a value shows in output. A saved value is not shown again.':
    '模型看不到值的变量：模型只知道名字，输出里出现值的地方显示为 %NAME%。保存后的值不再显示。',
  "The model knows a secret only by name. Where a tool's output shows the value, you read %NAME%, not the shell's $NAME. A saved value is not shown again.":
    '模型只知道密钥的名字。工具输出里出现值的地方显示为 %NAME%，不是 shell 的 $NAME。保存后的值不再显示。',
  variable: '变量',
  value: '值',
  'new…': '新建…',
  'edit…': '编辑…',
  delete: '删除',
  ok: '确定',
  'new variable': '新建变量',
  'edit variable': '编辑变量',
  'new secret': '新建密钥',
  'edit secret': '编辑密钥',
  'variable name': '变量名',
  'variable value': '变量值',
  'leave empty to keep the value': '留空则保留原值',
  'secret: the model never sees the value': '密钥：模型看不到值',
  'a variable name is capital letters, digits and _, starting with a letter':
    '变量名只能用大写字母、数字和下划线，并以字母开头',
  '{name} is already a variable': '已有名为 {name} 的变量',
  '{name} is already a secret': '已有名为 {name} 的密钥',
  "A shell variable on this system is $NAME. In a tool's arguments write %NAME%, and Circle puts the value in when the tool runs. The model also reads the values.":
    '本机 shell 变量写成 $NAME。工具参数里写 %NAME%，执行时 Circle 会换成变量值。模型也能看到这些值。',
  'add skill': '添加技能',
  'skill name': '技能名称',
  'skill description': '技能说明',
  'skill instructions': '技能正文',
  'skill added': '已添加技能',
  'use a name like review-diff': '用 review-diff 这样的名字',
  viewing: '正在查看',
  'show or hide the sidebar': '显示或隐藏侧边栏',
  'background the turn': '把这一轮放到后台',
  'press the new key': '按下新的按键',
  'reset key': '恢复默认',
  'that key is already used': '这个按键已经用过了',
  'clear the draft': '清空草稿',
  'resume a session': '恢复会话',
  'search history': '搜索记录',
  'next thinking depth': '下一个思考深度',
  'focus the plan': '查看计划',
  'expand tool details': '展开工具详情',
  'copy the last answer': '复制上一条回答',
  'queue a follow-up': '排队一条追加消息',
  'paste an image': '粘贴图片',
  suspend: '暂停进程',
  // settings: workspace trust, protected files, network trust, keyboard
  'Circle reads a folder and runs in it only after you trust it. Trusting a folder lets Circle load the instructions, skills, commands and extensions that live in it.':
    '文件夹经明确信任后，Circle 才会读取并在其中运行。信任后会加载该文件夹中的指令、技能、命令和扩展。',
  'remove…': '删除…',
  'Circle is working in this folder now': 'Circle 正在这个文件夹里工作',
  'remove {name}?': '删除 {name}？',
  'remove workspace': '删除工作区',
  'Circle stops trusting this folder and hides its conversations from the sidebar. The files stay where they are, and so does the history: archived sessions stay under all sessions, and opening the folder again trusts it once you confirm.':
    'Circle 不再信任这个文件夹，侧栏也不再显示它的会话。文件都留在原处，记录也还在：归档的会话在“所有会话”里能看到，重新打开这个文件夹并确认后才会再次信任。',
  'Terminal tabs and tasks still running in these conversations stop.':
    '这些会话里仍在运行的终端标签页和任务会停止。',
  '{n} conversation': '{n} 个会话',
  '{n} conversations': '{n} 个会话',
  '{name} is no longer trusted and its sessions are archived':
    '{name} 已不再受信任，它的会话已归档',
  '{name} is no longer trusted and no longer listed':
    '已不再信任 {name}，且不再列出',
  'File tools skip or refuse matching names, and shell commands that name one are denied. Commands that reach a file indirectly are not blocked. * is any run of characters and ? is one character, and only the name counts: write *.key, never secrets/*.key.':
    '文件工具会跳过或拒绝匹配的名称，直接写出这些名称的 shell 命令会被拒绝。间接访问文件的命令不会被阻止。? 表示一个字符，* 表示任意多个字符，而且只比对文件名：写 *.key，不要写 secrets/*.key。',
  'new file pattern': '新文件样式',
  'for example *.key': '例如 *.key',
  'for example deploy.key': '例如 deploy.key',
  add: '添加',
  'a pattern is a file name, not a path: drop the folders':
    '样式是文件名，不是路径：请去掉文件夹',
  '{pattern} is already on the list': '{pattern} 已经在列表里',
  '{pattern} is on the always protected list, so it needs no pattern':
    '{pattern} 本来就一直受保护，不需要再加样式',
  'remove {pattern}': '删除 {pattern}',
  'no extra patterns yet': '还没有添加样式',
  '{n} extra pattern': '另外 {n} 个样式',
  '{n} extra patterns': '另外 {n} 个样式',
  'Circle reads these when it starts, so restart the application for a change to take effect.':
    'Circle 启动时读取这些设置，改动后要重启应用才会生效。',
  'check a file name': '检查一个文件名',
  '{name} is protected by {pattern}': '{name} 受 {pattern} 保护',
  '{name} is not protected': '{name} 不受保护',
  'always protected · {n} patterns': '一直受保护 · {n} 个样式',
  "Circle's own list. An extra pattern adds to it and can never take a name away from it.":
    'Circle 自己的列表。添加的样式只能往里加，不能从里面去掉任何一个。',
  'Circle checks a server against these before it sends anything: its model, the model list, updates, a page it opens, and a server it reaches by URL. Certificates are never accepted without this check, and Circle never changes the trust of the operating system itself.':
    'Circle 发出任何请求前都会拿这些证书核对服务器：它的模型、模型列表、更新、它打开的页面，以及它按 URL 访问的服务器。核对不过的证书一律不接受，Circle 也不会改动操作系统本身的信任。',
  'trusted in total': '一共信任',
  '{n} added by Circle': 'Circle 另外添加 {n} 个',
  'none added by Circle': 'Circle 没有另外添加',
  route: '连接路径',
  'through a proxy': '经过代理',
  'at {host}': '位于 {host}',
  'no proxy: Circle reaches the server itself':
    '没有代理：Circle 自己连到服务器',
  certificates: '证书',
  '{n} certificate': '{n} 张证书',
  '{n} certificates': '{n} 张证书',
  'the roots Node.js ships with': 'Node.js 自带的根证书',
  'the PEM bundle named by SSL_CERT_FILE': 'SSL_CERT_FILE 指定的 PEM 证书包',
  'the PEM files in the folder named by SSL_CERT_DIR':
    'SSL_CERT_DIR 指定文件夹里的 PEM 文件',
  'the file named by NODE_EXTRA_CA_CERTS': 'NODE_EXTRA_CA_CERTS 指定的文件',
  'the files named by trust_cert_files in settings':
    '设置里 trust_cert_files 指定的文件',
  'the files named by CIRCLE_TRUST_CERTS for this run':
    'CIRCLE_TRUST_CERTS 为本次运行指定的文件',
  'named by a setting': '由设置指定',
  'Circle adds these to the roots it already trusts, and hands the whole set to every command and tool it starts.':
    'Circle 把这些加进本来就信任的根证书，并把它信任的整套交给它启动的每个命令和工具。',
  'Nothing of your own is trusted yet beyond the defaults. Name a PEM file in trust_cert_files, or set SSL_CERT_FILE, and restart Circle to add your own.':
    '尚未添加默认列表之外的受信任证书。在 trust_cert_files 中指定 PEM 文件，或设置 SSL_CERT_FILE，然后重启 Circle。',
  'Every action starts on its default key. Choose change… and press the keys you want instead; esc gives up. These keys belong to this application; the terminal reads keybindings.json.':
    '每个动作默认使用原按键。选择“更改…”后按下新按键，按 esc 放弃。这些设置仅适用于桌面应用；终端读取 keybindings.json。',
  key: '按键',
  'press a key…': '请按一个键…',
  'change the key for {action}': '更改 {action} 的按键',
  'reset the key for {action}': '还原 {action} 的按键',
  'stop recording for {action}': '停止录制 {action} 的按键',
  'back to {key}': '改回 {key}',
  'one key on two actions:': '一个按键对应多个动作：',
  'reset every key': '还原所有按键',
  'edit the bindings as JSON': '用 JSON 编辑按键绑定',
  apply: '应用',
  'The same spelling as keybindings.json: an action and its key, or a list of keys. Applying this replaces every change made above.':
    '写法与 keybindings.json 相同：一个动作配一个按键，或者一个按键列表。应用这里的内容会替换上面所做的全部改动。',
  'a letter or a number needs ctrl, alt, shift or cmd with it':
    '字母或数字要和 ctrl、alt、shift 或 cmd 一起用',
  'stop the current turn': '停止当前这一轮',
  'close Circle': '关闭 Circle',
  'pause Circle and go back to the shell': '暂停 Circle 并返回 shell',
  'switch to another conversation': '切换到另一个会话',
  'choose a model': '选择模型',
  'switch to the next model': '切换到下一个模型',
  'switch to the next approval mode': '切换到下一个审批模式',
  'switch to the next thinking depth': '切换到下一个思考深度',
  'show or fold the thinking': '显示或折叠思考',
  'show or fold tool output': '显示或折叠工具输出',
  'paste a picture': '粘贴图片',
  'search earlier messages': '搜索之前的消息',
  'enter a secret': '输入密钥',
  'start a new line': '换行',
  'move the running command to the background': '把正在运行的命令转到后台',
  // skills tool restrictions
  'allowed-tools: {tools}': '允许的工具：{tools}',
  'disallowed-tools: {tools}': '禁用的工具：{tools}',
  '{name} {field} {entry}: not a tool name · not applied':
    '{name} 的 {field} {entry}：不是工具名称 · 未生效',
  '{name} names tools that do not exist in {field}: {missing} · not applied':
    '{name} 在 {field} 中写了不存在的工具：{missing} · 未生效',
  '{name} allowed-tools {entry}: only execute takes a pattern · not applied':
    '{name} 的 allowed-tools {entry}：只有 execute 接受模式 · 未生效',
  '{name} disallowed-tools {entry}: a whole tool is withheld, never part of its calls · not applied':
    '{name} 的 disallowed-tools {entry}：禁用的是整个工具，不能只禁用其中部分调用 · 未生效',
  '{name} disallowed-tools {entry}: always offered · not applied':
    '{name} 的 disallowed-tools {entry}：该工具始终提供 · 未生效',
  '{detail} · not applied': '{detail} · 未生效',
};
