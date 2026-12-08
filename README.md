# 缝合 Surgery

SillyTavern 第三方扩展：和"本体"（基础模型，脱离角色人设的对话）讨论怎么改预设/世界书，定版后插件自动把结构化结果缝合进去，不需要手动编辑 JSON。

## 现状

**第一版真实对接，尚未在真机酒馆里实测**，对照 SillyTavern/SillyTavern release 分支源码核实了下面这些内部 API 之后重写，不再是占位实现：

- 扩展能被酒馆加载，提供三种入口（设置区面板、魔法棒菜单、可拖动悬浮球），默认都打开，可以在设置区面板里分别关掉，互不依赖
- 点击后弹出"缝合模式"面板（真实弹窗 API `callGenericPopup`），分预设/世界书两个 tab
- 面板支持从已保存的预设/世界书里选一条参考条目，连同内容塞进讨论上下文
- 讨论区走真实的"安静生成"（`generateRaw`，不进聊天记录、不走当前角色人设），每次请求都会把"当前预设/世界书的真实 identifier/uid 清单"和可选的参考条目一起发给模型
- 点"缝合（定版）"会额外追加一条指令，要求模型把方案转成固定格式的 ```json patch，插件提取代码块 → 校验 identifier/uid 是否真实存在 → 弹出预览确认 → 真正写回并调用酒馆自己的保存接口

`node --check` 语法检查已过，但**没有在真实酒馆环境里跑过**——ES module 的导入路径、酒馆弹窗/生成 API 的实际行为，都要等你装进酒馆实测才能确认完全正确。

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

## 待实测确认（理论上没问题，但要真机验证）

- [ ] 这几处直接 `import` 核心文件（`../../../openai.js`、`../../../world-info.js`）的相对路径，在用户实际的扩展安装目录下是否准确（当前假设扩展装在 `public/scripts/extensions/third-party/<name>/` 这一层）
- [ ] `generateRaw` 传数组当 `prompt` 时，在用户当前连接的后端（Gemini 等）下是否真的完全不受当前角色人设/世界书干扰
- [ ] `jsonSchema` 参数在用户的后端下大概率不支持（这个参数主要对本地 TabbyAPI/llama.cpp 这类生效），所以当前没有依赖它，纯靠文字规则 + ```json代码块，需要实测模型听不听话
- [ ] 预设的 `prompt_order` 当前只简单处理了 `prompt_order[0].order`（没有按角色/分组细分），多角色场景下可能需要细化
- [ ] 世界书新增条目后，如果对应编辑窗口当时开着，界面可能不会自动刷新，需要手动切一下或重新打开
- [ ] 悬浮球的位置目前存在浏览器 `localStorage` 里（纯本机记忆，换设备/清浏览器数据会重置为默认位置），没有做防止拖出屏幕边界的处理

## 安装

作为第三方扩展，通过酒馆扩展管理器 "Install Extension" 粘贴本仓库地址安装。
