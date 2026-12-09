# 缝合 Surgery

SillyTavern 第三方扩展：和"本体"（基础模型，脱离角色人设的对话）讨论怎么改预设/世界书，定版后插件自动把结构化结果缝合进去，不需要手动编辑 JSON。

## 现状

**第三版**，在真机实测反馈的基础上迭代过两轮：

- 扩展能被酒馆加载，提供三种入口（设置区面板、魔法棒菜单、可拖动悬浮球），默认都打开，可以在设置区面板里分别关掉，互不依赖
- 点击后弹出"缝合模式"面板（真实弹窗 API `callGenericPopup`，用 `POPUP_TYPE.DISPLAY` 去掉了酒馆弹窗自带的"确定"按钮，避免和面板自己的按钮混在一起分不清该点哪个）
- **预设和世界书不再是互斥的两个 tab**：当前生效的预设永远在讨论上下文里，另外可以选一本"本次要一起改的世界书"带进来，一次讨论定版可以同时产出两边的改动（结构化 patch 里每条 op 带 `target: preset|worldbook` 字段）
- 面板支持从已保存的预设/世界书里选一条参考条目（只读，不会被修改），连同内容塞进讨论上下文
- 讨论区改成真正的聊天气泡（用户消息靠右、本体消息靠左），本体回复用酒馆自带的 showdown 转一下 markdown，不会再把 `**加粗**` 原样显示成星号
- 讨论区走真实的"安静生成"（`generateRaw`，不进聊天记录、不走当前角色人设），每次请求都会把"当前预设/世界书的真实 identifier/uid 清单"和可选的参考条目一起发给模型
- 点"缝合（定版）"会额外追加一条指令，要求模型把方案转成固定格式的 ```json patch，插件提取代码块 → 校验 identifier/uid 是否真实存在 → 弹出预览确认 → 真正写回
- **设置区可以给"缝合模式"单独配一个 LLM API**，跟拾帧插件"中文转Tag"功能的"跟随主API/独立配置"是同一套模式：下拉框选"跟随酒馆当前连接"（默认）或"使用独立配置"；选独立配置后填 API 地址 + Key + 模型名（地址支持任意 OpenAI 兼容接口/中转，也可以填 Claude 官方兼容端点），还能点"拉取模型列表"按钮自动填充模型名候选（填进一个可以手打的 datalist，拉取失败也不影响手动填）。选了独立配置之后，讨论和定版的所有请求都走这个独立配置，不碰你平时聊天用的那个连接，也不吃那个连接当前绑定的角色卡/世界书
- **写回预设新条目时，字段格式和酒馆 UI 里手动点"New Prompt"得到的结果完全一致**：直接调用酒馆自己 PromptManager 实例的 `addPrompt`/`appendPrompt`/`getUuidv4` 等方法生成新条目，而不是自己手搓一个字段不全的对象（这是实测反馈"新条目格式不对"之后的修复，原因是之前手搓的对象缺了 `enabled`/`marker` 等酒馆自己会补的默认字段）

`node --check` 语法检查已过，部分功能（入口、弹窗、基础讨论往返）已过真机初测，`insert` 这条路径的格式修复还未经你重新实测确认。

## 设计思路（详见与开发者的讨论记录）

1. **不常驻改动原预设/世界书**：缝合所需的格式规则、示例，只在触发"缝合模式"时临时组装成一次性请求发给模型，不写进用户平时在用的那份预设里，避免和正常跑故事的思维链打架。
2. **讨论阶段不强制格式**：进入面板后可以和本体正常聊、砍方案，只有点"缝合"按钮时才额外请求一次结构化 patch。
3. **结构化 patch 用固定壳子包裹**（比如 ```json 代码块），插件只做确定性提取（代码块 + JSON.parse），不依赖解析自然语言。
4. **参考条目注入**：面板支持从已保存的预设里选一条已有条目，连同其完整内容一起塞进讨论上下文，方便"参考这条改"这种场景。
5. **应用前必须预览确认**：即使格式再可靠，写回预设/世界书前也要弹一次人工确认，避免静默写入导致的隐蔽问题。

## 已核实的真实 API（对照 SillyTavern release 分支源码）

- 魔法棒菜单：对照 `public/scripts/extensions.js` 的 `addExtensionsButtonAndMenu` 和其他内置扩展（如 `attachments`、`token-counter`）的按钮写法，确认往 `#extensionsMenu` 里 append 一个 `.list-group-item` 即可；点击菜单外任意位置会自动收起菜单，不需要额外处理
- 弹窗：`getContext().callGenericPopup` / `POPUP_TYPE`
- 安静生成：`getContext().generateRaw({ prompt, quietToLoud })`，`prompt` 可以直接传 `{role, content}[]` 数组
- 预设（聊天补全类型，用户当前用的就是这种）：`getContext().chatCompletionSettings`（即 `oai_settings`，含 `.prompts` / `.prompt_order`，活对象，改了就是改当前生效的预设）；列出所有已保存预设用 `getPresetManager('openai').getPresetList()`，取某个已保存预设的完整内容用 `getCompletionPresetByName(name)`；写回用 `getPresetManager('openai').savePreset(name, presetBody)`，`presetBody` 由 `openai.js` 导出的 `getChatCompletionPreset(oai_settings)` 生成（已确认这个映射表里包含 `prompts`/`prompt_order`）
- 世界书：`getContext().loadWorldInfo(name)` / `saveWorldInfo(name, data, true)`，数据结构是 `{ entries: { [uid]: entry } }`；新增条目用 `world-info.js` 导出的 `createWorldInfoEntry(name, data)`；`position` 字段对应 `world_info_position` 这个枚举（before/after/ANTop/ANBottom/atDepth/EMTop/EMBottom/outlet）
- 独立 API（方式一，连接管理器）：酒馆自带的"连接管理器"扩展把每套 API/模型/预设绑定存成一个"配置文件(profile)"，存在 `getContext().extensionSettings.connectionManager.profiles`（数组，每项有 `id`/`name` 等字段）。真正单独发一次请求用 `getContext().ConnectionManagerRequestService.sendRequest(profileId, messages, maxTokens, options)`，不会动"当前酒馆正在用的连接"这个全局状态，返回值是 `{content: "纯文本回复"}`。如果这个扩展被用户自己禁用了，提前读 `extensionSettings.disabledExtensions` 能判断到并给出友好提示而不是让它直接报错
- 独立 API（方式二，插件里直接填 Key）：`custom-request.js` 导出的 `ChatCompletionService.sendRequest(payload, extractData)` 直接 POST 到酒馆后端 `/api/backends/chat-completions/generate`，不需要任何"配置文件"。对照 `src/endpoints/backends/chat-completions.js` 的 `sendClaudeRequest` 确认过：传 `chat_completion_source: 'claude'` 时，如果 payload 里带了 `reverse_proxy`，密钥就直接读 `proxy_password` 字段而不是去读酒馆保存的 secret——这本来是给"反向代理"用的参数，但拿它当"直接传一次性密钥"用也完全成立（酒馆后端源码本来就是这么写的，不是绕开酒馆私自拼协议）。所以把 `reverse_proxy` 填成 Anthropic 官方地址 `https://api.anthropic.com/v1`、`proxy_password` 填用户自己粘贴的 Key，就能不经过连接管理器直接打到 Claude。`model` 字段就是 Anthropic 的原始模型 id 字符串（比如 `claude-sonnet-5`），酒馆服务端会用正则识别型号判断要不要开思考/工具等特性，不需要额外配置。**这个 Key 目前是明文存在 `extensionSettings` 里（也就是酒馆自己的 `settings.json`），没有走酒馆的 secret 管理/加密，只适合单用户本机场景**
- 预设新增条目：`openai.js` 导出的 `promptManager` 单例（ES module 的 `let` 导出是活绑定，import 进来会跟着酒馆内部状态更新，不是死值）。`promptManager.addPrompt(partialPrompt, identifier)` 内部会补上 `system_prompt:false / enabled:false / marker:false` 等默认字段（和 UI 自己"New Prompt"按钮走的是同一个函数）；`promptManager.appendPrompt(prompt, character)` 把新条目接入 order 列表（默认插最前、`enabled:false`，之后再按 anchor 挪位置）；`promptManager.activeCharacter` 在酒馆当前的 `promptOrder.strategy: 'global'` 配置下固定是 `{id: 100001}` 这个"全局虚拟角色"，所以不用关心具体是哪个角色卡；改完调 `promptManager.saveServiceSettings()`（内部就是 `saveSettingsDebounced`）+ `promptManager.render(false)` 刷新界面
- Markdown 渲染：酒馆核心把 showdown 挂在全局 `window.showdown`，直接 `new window.showdown.Converter()` 用，不用额外导入
- 按钮排版踩的坑：酒馆自己的 `.menu_button` 基础样式是 `width: min-content`，配合没有空格可断的中文按钮文字，会被浏览器压缩成"每个字单独一行"（这正是第一版截图里"预设"/"世界书"竖排的真正原因，不是没套上自己的 CSS）。修法是给本插件的按钮强制 `white-space: nowrap; width: auto;`

## 待实测确认（理论上没问题，但要真机验证）

- [ ] 这几处直接 `import` 核心文件（`../../../openai.js`、`../../../world-info.js`）的相对路径，在用户实际的扩展安装目录下是否准确（当前假设扩展装在 `public/scripts/extensions/third-party/<name>/` 这一层）
- [ ] `generateRaw` 传数组当 `prompt` 时，在用户当前连接的后端（Gemini 等）下是否真的完全不受当前角色人设/世界书干扰
- [ ] `jsonSchema` 参数在用户的后端下大概率不支持（这个参数主要对本地 TabbyAPI/llama.cpp 这类生效），所以当前没有依赖它，纯靠文字规则 + ```json代码块，需要实测模型听不听话
- [x] ~~预设新条目字段格式不对~~：已修复，改用酒馆自己的 `promptManager.addPrompt`/`appendPrompt`，待重新实测确认
- [ ] 世界书新增条目后，如果对应编辑窗口当时开着，界面可能不会自动刷新，需要手动切一下或重新打开
- [ ] 悬浮球的位置目前存在浏览器 `localStorage` 里（纯本机记忆，换设备/清浏览器数据会重置为默认位置），没有做防止拖出屏幕边界的处理
- [ ] 新加的"直接填 Claude Key"这条路径（`ChatCompletionService.sendRequest` + `reverse_proxy`/`proxy_password` 覆盖密钥）完全没有实测过，需要确认：①密钥格式对不对能跑通一次请求 ②`model` 填的 id 字符串酒馆后端认不认 ③真出错时报错信息是否看得懂（现在只是把 `result.content` 原样抛出来，没有针对这条路径单独包一层更友好的错误提示）

## 安装

作为第三方扩展，通过酒馆扩展管理器 "Install Extension" 粘贴本仓库地址安装。
