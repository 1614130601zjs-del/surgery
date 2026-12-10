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
- **弹窗改成自建的全屏遮罩居中卡片，不再依赖酒馆自己的 `callGenericPopup`**：实测反馈原来那种在某些主题/窄屏下看起来像是没有自己独立的窗口，跟下面的原始聊天输入框叠在一起，悬浮球也会透出来。现在弹窗有自己的遮罩层（挡住下面所有内容，含悬浮球——打开弹窗时悬浮球会暂时隐藏，关闭后恢复）、自己的关闭按钮（右上角 ×，点遮罩空白处或按 Esc 也能关），卡片本身限制最大宽度/高度并居中
- **本体回复改成像酒馆自己的"swipe"一样可以留着多个版本来回切换对比，而不是重roll就覆盖掉旧的**：最后一条回复点重roll会在原来基础上多生成一个新版本，用气泡下面的 `‹ 2/3 ›` 左右箭头在几个版本间切换查看，方便对比"哪条回复改出来的效果更好"；定版类型的回复不管现在显示的是第几个版本，气泡下面都有一个"应用这版"按钮，可以单独对着某一版手动触发一次提取 patch→校验→预览→应用，不用重新生成
- **新增"缝合记录"**：面板里多了一个可展开的"缝合记录"区域，每次真正写入预设/世界书之前都会先存一份当时内容的完整快照；记录列表里每条都有"回退"（整个状态退回到这次缝合之前）和"重新应用"（把当初那份 patch 原样再跑一次，且会先对当前状态拍个新快照，所以这个操作本身也能再被回退）。这份记录只存在内存里，刷新页面/重新打开酒馆会清空，不是长期存档

`node --check` 语法检查已过，部分功能（入口、弹窗、基础讨论往返）已过真机初测，`insert` 这条路径、黑白 UI、拆分 API、默认世界书选中、新的自建弹窗、版本切换、缝合记录这几处都还没经你重新实测确认。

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
- 弹窗不再依赖 `callGenericPopup`，也不再是纯 `position: fixed` 的 div + 堆 z-index：改成浏览器原生 `<dialog>` 元素配合 `.showModal()`。原生 dialog 打开后会被渲染进浏览器单独维护的"顶层"(top layer)，天生盖在普通文档内容之上，不受任何祖先元素 `transform`/`filter` 造成的层叠上下文限制——这正是之前 `position:fixed` + 超高 z-index 方案解决不了"弹窗跑到背景那层后面"问题的根本原因（z-index 只在同一个层叠上下文内部才有意义，一旦被某个有 transform 的祖先关进了它自己的局部层叠上下文，再大的 z-index 也没用）。这个修法参考自己另外两个插件 duangduang/duangpet 里 `dd-viewer` 的做法，读了源码确认它们之前也踩过一模一样的坑，就是靠换成原生 `<dialog>` + `showModal()` 修好的。关闭统一走 dialog 的 `close` 事件做清理（无论是点关闭按钮、点遮罩空白处调用 `dlg.close()`，还是用户直接按 Escape 触发原生的 cancel/close），不用在多处重复清理逻辑；卡片用 `margin: auto` 在 dialog 内部居中，`::backdrop` 伪元素负责遮罩变暗。回退/重新应用的"快照"用浏览器原生 `structuredClone()` 深拷贝 `settings.prompts`/`prompt_order`/世界书 `entries`，不依赖任何酒馆内部 API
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
- [ ] 自建的弹窗遮罩完全没有实测过：是否真的盖住了悬浮球和下面的聊天输入框、手机上滚动/虚拟键盘弹出时卡片会不会跑位、点遮罩空白处关闭会不会误触
- [ ] "弹窗出现在正文背景那一层后面"这个问题：前两次分别尝试了"自建 fixed 遮罩"和"z-index 拉满+挂在 html 下"都没解决，第三次改成了原生 `<dialog>` + `showModal()`（顶层渲染，理论上能绕开任何 transform/层叠上下文陷阱，参考了 duangduang/duangpet 之前修好这个问题的做法），但还没有被用户重新验证过，需要确认这次是不是真的好了
- [ ] 版本切换(‹ i/N ›)和"应用这版"按钮没有实测过：多个版本之间切换显示是否正确、对着非最新版本点"应用这版"能不能正常提取并走完校验/预览/应用流程
- [ ] "缝合记录"的回退/重新应用完全没有实测过：回退后预设/世界书是否真的完全恢复、`structuredClone` 对预设/世界书里可能存在的特殊字段(比如某些不可克隆的值)会不会报错、重新应用是否会和回退之后的状态冲突

## 安装

作为第三方扩展，通过酒馆扩展管理器 "Install Extension" 粘贴本仓库地址安装。
