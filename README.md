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
- **聊天(讨论)和缝合(定版)各自可以单独配一个 LLM API**，跟拾帧插件"中文转Tag"功能的"跟随主API/独立配置"是同一套模式：下拉选"跟随酒馆"或"独立配置"；独立配置填 API 地址(任意 OpenAI 兼容接口/中转) + Key + 模型名，能点"拉取模型"按钮自动填充模型名候选(datalist，手打也行)。两套配置互相独立，平时讨论可以继续用跟随酒馆的模型，只在定版那一下换成另一个模型单独跑，也可以反过来
- **API 设置从扩展设置区挪进了"缝合模式"弹窗本身**：弹窗右上角一个齿轮图标，点开才展开两套 API 配置，不占日常讨论的视觉空间；弹窗整体改成黑白极简配色、限制最大宽度并居中，世界书/参考条目那块折叠进一个可展开的 `<details>`，整体更紧凑
- **"一起修改的世界书"默认自动选中当前角色卡绑定的那本世界书**(读 `character.data.extensions.world`)，不用每次都从下拉列表里翻找，当然还是可以手动换成别的
- **"参考条目"选择区可以在设置区整体开关**：之前这块是焊死显示在面板里的，现在扩展设置区多了一个勾选框(默认开)，关掉之后面板里就不出现这一块了(不影响已经选过的参考条目继续生效，只是不让它常驻占地方)
- **本体最后一条回复旁边有个重roll按钮**（空回复/不满意回复都能用）：点一下会把这条回复从讨论记录里摘掉，按它原本是"普通讨论"还是"定版"重新请求一次；定版那条重roll出来之后，照常走一遍提取 patch→校验→预览确认的流程，不用自己再点一次"缝合"
- **可选带入最近 N 条正文消息**：默认关闭(勾选框)，因为默认情况下"本体"只看得到预设结构+面板内讨论，完全看不到酒馆正文聊天记录，不知道当前预设实际跑出来的效果/剧情进展到哪了。勾上之后会把最近 N 条(数字可调，默认 10)正文消息(跳过隐藏的系统消息)截断后一起塞进讨论上下文，并明确告诉模型这些只是参考、不要在里面扮演或续写
- **写回预设新条目时，字段格式和酒馆 UI 里手动点"New Prompt"得到的结果完全一致**：直接调用酒馆自己 PromptManager 实例的 `addPrompt`/`appendPrompt`/`getUuidv4` 等方法生成新条目，而不是自己手搓一个字段不全的对象（这是实测反馈"新条目格式不对"之后的修复，原因是之前手搓的对象缺了 `enabled`/`marker` 等酒馆自己会补的默认字段）

`node --check` 语法检查已过，部分功能（入口、弹窗、基础讨论往返）已过真机初测，`insert` 这条路径、新的黑白 UI、拆分 API、默认世界书选中这几处都还没经你重新实测确认。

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
- 独立 LLM API（聊天/缝合各一套）：复用酒馆后端已有的 `/api/backends/chat-completions/generate`（独立请求，`chat_completion_source: "custom"` + `custom_url` + `custom_include_headers` 带 `Authorization: Bearer <key>`）和 `/api/backends/chat-completions/status`（拉取模型列表，把地址/Key 当 `reverse_proxy`/`proxy_password` 传入）这两个通路，对照 `src/endpoints/backends/chat-completions.js` 确认是酒馆后端本就支持的用法，跟拾帧插件"中文转Tag"功能里的 `qlRequestLlmTagViaCustomApi`/`qlFetchLlmTagModels` 是同一套做法。**Key 明文存在 `extensionSettings`（也就是酒馆自己的 `settings.json`）里，没有走酒馆的 secret 管理/加密，只适合单用户本机场景**
- 当前角色卡绑定的世界书：`character.data.extensions.world`，对照 `world-info.js` 的 `getCharBookCallback` 确认这是角色卡"主要"lorebook 绑定字段；`characters`/`characterId` 两个字段本身也是 `getContext()` 暴露的（对照 `st-context.js`）
- 正文聊天记录：`getContext().chat` 本身就是当前聊天的消息数组（对照 `st-context.js` 确认是实时暴露的，不是快照），每条消息形如 `{is_user, is_system, name, mes, ...}`（对照 `public/script.js` 里消息对象的构造方式确认字段名）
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
- [ ] 独立 LLM API 这条路径（`chat_completion_source: "custom"` 直打 `/api/backends/chat-completions/generate`、`/status` 拉模型列表）完全没有实测过：①能不能跑通一次真实请求 ②"拉取模型"按钮在真实中转站/官方端点下返回格式对不对得上解析逻辑 ③聊天和缝合各自独立配置时互不干扰
- [ ] 黑白配色 + 居中 + 齿轮收纳 API 设置这套新布局还没在真机上看过实际效果（尤其手机端弹窗宽度、`<details>` 折叠交互）
- [ ] "一起修改的世界书"自动默认选中角色卡绑定世界书这个逻辑还没验证：角色卡确实绑了世界书、没绑世界书、绑的世界书不在已保存列表里这三种情况分别会怎样
- [ ] "带入最近 N 条正文消息"这个新功能完全没有实测过：`context.chat` 的消息数量/顺序是否符合预期，截断长度(300字/条)是否够用或太啰嗦，勾上之后模型会不会真的老实"只参考不续写"
- [ ] 重roll按钮没有实测过：普通讨论回复重roll、定版回复重roll(含后续提取/校验/应用流程是否正常触发)这两种场景都要确认

## 安装

作为第三方扩展，通过酒馆扩展管理器 "Install Extension" 粘贴本仓库地址安装。
