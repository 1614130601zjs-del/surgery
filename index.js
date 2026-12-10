// 缝合 Surgery —— 第二版：UI 改成聊天气泡 + 预设/世界书合并成一次讨论（不再是互斥的两个 tab）
//
// 已核实的酒馆内部 API（对照 SillyTavern/SillyTavern release 分支源码确认，均为公开导出/getContext()
// 暴露的函数，不是内部私有实现）：
//   - 安静生成（不进聊天记录、不走当前角色人设）：script.js 的 generateRaw / generateRawData，
//     经 getContext().generateRaw 暴露。其 prompt 参数支持直接传一个 {role, content}[] 数组。
//   - 聊天补全(Chat Completion，包括 OpenAI 兼容/Gemini 等)预设的真实结构：
//     oai_settings（经 getContext().chatCompletionSettings 暴露）里的 .prompts（条目数组，
//     每条有 identifier/role/content/name 等字段）和 .prompt_order（按 identifier 排序+开关）。
//   - 读取"所有已保存的预设"：getContext().getPresetManager('openai').getPresetList()；
//     取单个已保存预设的完整内容用 getCompletionPresetByName(name)。
//   - 写回预设：getPresetManager('openai').savePreset(name, presetBody)，presetBody 用
//     openai.js 导出的 getChatCompletionPreset(oai_settings) 生成（已确认包含 prompts/prompt_order）。
//   - 世界书：getContext().loadWorldInfo(name) / saveWorldInfo(name, data, true)，
//     数据结构 { entries: { [uid]: entry } }；新增条目用 world-info.js 导出的 createWorldInfoEntry；
//     position 字段对应 world_info_position 枚举。
//   - 弹窗：getContext().callGenericPopup，用 POPUP_TYPE.DISPLAY 隐藏自带的"确定/取消"按钮，
//     只留右上角关闭图标，避免和面板自己的按钮重复、让人分不清该点哪个。
//   - Markdown 渲染：酒馆核心会把 showdown 挂到 window.showdown（lib.js 里 `window.showdown = showdown`），
//     直接 new window.showdown.Converter() 用，不用额外导入。
//
//   - 独立 LLM API（讨论/缝合专用，跟酒馆当前连接分开）：复用酒馆后端已有的
//     /api/backends/chat-completions/generate（独立请求）和
//     /api/backends/chat-completions/status（拉取模型列表）这两个通路，
//     chat_completion_source 传 "custom"，地址/Key 走 custom_url +
//     custom_include_headers(Authorization: Bearer ...)——跟拾帧插件"中文转Tag"
//     功能里"跟随主API或独立配置"同一套做法，对照 src/endpoints/backends/
//     chat-completions.js 确认是酒馆后端本就支持的用法。
//
// 这一版的改动（针对实测反馈）：
//   1. 面板从"预设/世界书"两个互斥 tab，改成一次讨论里两边都能摸：预设(当前生效的那份)永远在场，
//      另外可以选一本"本次要改的世界书"一起带进上下文；结构化 patch 里每条 op 带 target 字段
//      (preset/worldbook)，一次定版可以同时产出两边的改动。
//   2. 讨论区改成真正的聊天气泡：用户消息靠右、本体消息靠左，本体回复用 showdown 转一下 markdown，
//      不然 **加粗** 这种符号会原样显示成星号，混在一起很难看出是谁说的话。
//   3. 弹窗类型从 POPUP_TYPE.TEXT 换成 POPUP_TYPE.DISPLAY，去掉自带的"确定"按钮（之前截图里中间
//      莫名其妙多出来的"确定"就是这个，和面板自己的按钮重复、容易点错）。
//
// 仍然要靠你实测确认的点（README 里也列了）：
//   - generateRaw 在你当前连接的后端(Gemini等)下是否真的完全不受人设/世界书干扰
//   - jsonSchema 大概率你的后端不支持，纯靠文字规则 + ```json代码块，需要实测模型听不听话
//   - prompt_order 当前只简单处理第一个 order 列表，没有按角色/分组细分

import { getContext } from "../../../extensions.js";
import { getChatCompletionPreset, promptManager } from "../../../openai.js";
import { createWorldInfoEntry, world_info_position } from "../../../world-info.js";

const MODULE_NAME = "surgery";

// ---------- 结构化输出的格式规则（讨论定版后追加的最后一条指令）----------

const PATCH_RULES = `
接下来请把我们刚才讨论定下来的改动，转换成一份结构化 patch，用于程序自动处理，不要再用自然语言描述。

严格按以下格式输出，只允许一个 \`\`\`json 代码块，代码块外不要写任何文字：

\`\`\`json
{
  "ops": [
    {
      "target": "preset" | "worldbook",
      "action": "insert" | "update" | "delete",

      "identifier": "仅 target=preset 时用：update/delete 必须是下面「当前预设条目清单」里真实存在的 identifier；insert 时留空",
      "anchor": "仅 target=preset 且 action=insert 时必填：要插在哪个已存在 identifier 的旁边",
      "anchor_position": "before" | "after",
      "role": "system" | "user" | "assistant",
      "name": "预设条目标题",
      "content": "条目正文，变量/宏按原样写（比如 {{user}}、{{char}}），且要模仿该预设里其它条目体现出的内部写法习惯",
      "enabled": true,

      "uid": "仅 target=worldbook 时用：update/delete 必须是下面「当前世界书条目清单」里真实存在的 uid；insert 时留空",
      "comment": "世界书条目标题/备注",
      "key": ["触发关键词1", "触发关键词2"],
      "position": "before_char" | "after_char" | "an_top" | "an_bottom" | "at_depth",
      "depth": 4,
      "order": 100,
      "disable": false
    }
  ]
}
\`\`\`

规则：
1. identifier / uid 绝对不能凭空编造。update/delete 必须从下面给出的真实清单里选。
2. target=preset 的 insert 必须给出 anchor（真实存在的 identifier）和 anchor_position。
3. target=worldbook 的 position 只能是列出的几个值之一；选 at_depth 时才需要填 depth。
4. 只输出真正要改的条目，没必要动的内容不要出现在 ops 里；一次 patch 里可以同时包含 preset 和 worldbook 的 op。
5. 不确定、没把握的改动，宁可少做，不要猜。
6. 如果用户是想"利用预设里现成的空/备用条目来实现新功能"（而不是另外新建一条），用 action=update 定位到那个已存在的 identifier，同时给出新的 name/content，并把 enabled 设为 true 来启用它——不要为了同一个效果另外 insert 一条新的。update 时 enabled 字段可以省略（不去动开关状态），也可以显式给 true/false。
7. 新写的条目正文，必须模仿"当前预设条目清单"里每条给出的内容片段所体现的写法习惯（比如有的预设 CoT 用"#phase 1""#phase 2"这类分阶段标题，有的用 {{setvar::变量名::值}} 这类语法把结果写进变量），不要自创一套跟现有条目风格不一致的写法。如果看不出规律或没有参考片段，直接问用户这份预设内部通常怎么写。
`;

// ---------- 入口：设置区面板 / 魔法棒菜单 / 悬浮球 ----------
// 三个入口都调用同一个 openSurgeryModal，互不依赖，装上后可以自由选用其中一种或多种。

const DEFAULT_SETTINGS = {
    showFloatingBall: true,
    showWandButton: true,
    showRefEntries: true, // 面板里"参考条目"那块(参考预设/参考世界书选择器)是不是常驻显示
    // 聊天(讨论阶段)和缝合(定版阶段)的 API 可以分开配，各自跟拾帧「中文转Tag」
    // 同一套 main/custom 模式：main = 跟随酒馆当前连接；custom = 独立的
    // OpenAI 兼容接口地址 + Key + 模型名。
    chatApiMode: "main", // "main" | "custom"
    chatApiUrl: "",
    chatApiKey: "",
    chatApiModel: "",
    finalizeApiMode: "main",
    finalizeApiUrl: "",
    finalizeApiKey: "",
    finalizeApiModel: "",
    // 默认不带入正文聊天记录（缝合模式只看预设结构+面板内讨论，避免剧情内容
    // 干扰"怎么改预设"这个任务）。打开后可以把最近 N 条正文消息也塞进上下文，
    // 方便"根据刚才那段剧情调整某个变量"这种场景。
    includeChatContext: false,
    chatContextCount: 10,
};

// 两套 API 配置共用的字段前缀，用来批量生成 HTML id / 读写 settings 字段。
const LLM_ROLES = [
    { role: "chat", label: "聊天 API" },
    { role: "finalize", label: "缝合 API" },
];

function getSurgerySettings() {
    const context = getContext();
    if (!context.extensionSettings[MODULE_NAME]) {
        context.extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (context.extensionSettings[MODULE_NAME][key] === undefined) {
            context.extensionSettings[MODULE_NAME][key] = DEFAULT_SETTINGS[key];
        }
    }
    return context.extensionSettings[MODULE_NAME];
}

// 拉取"独立配置"那个接口支持的模型列表，填进 datalist 自动补全（不是强制下拉，
// 手打也能用——有些中转站返回的模型名列表不全）。跟拾帧 qlFetchLlmTagModels
// 同一个思路：直接打酒馆后端 /api/backends/chat-completions/status，把独立配置的
// 地址/Key 当 reverse_proxy/proxy_password 传进去，不需要真的先填模型名。
// role: "chat" | "finalize"，决定读写哪一套输入框。
async function fetchLlmModels(role) {
    const $status = $(`#surgery_llm_${role}_status`);
    const $btn = $(`#surgery_llm_${role}_fetch`);
    const url = String($(`#surgery_llm_${role}_url`).val() || "").trim().replace(/\/$/, "");
    const key = String($(`#surgery_llm_${role}_key`).val() || "").trim();
    if (!url) {
        $status.text("请先填写 API 地址");
        return;
    }
    $btn.prop("disabled", true);
    $status.text("拉取中…");
    try {
        const resp = await fetch("/api/backends/chat-completions/status", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getContext().getRequestHeaders() },
            body: JSON.stringify({ chat_completion_source: "openai", reverse_proxy: url, proxy_password: key }),
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => "");
            throw new Error(`HTTP ${resp.status}：${text.slice(0, 200)}`);
        }
        const data = await resp.json();
        if (data?.error && !Array.isArray(data?.data)) {
            throw new Error(String(data?.message || "接口返回了错误"));
        }
        const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
        const ids = [...new Set(list.map((m) => (typeof m === "string" ? m : m?.id)).filter((x) => typeof x === "string" && x))].sort();
        $(`#surgery_llm_${role}_model_list`).html(ids.map((id) => `<option value="${escapeHtml(id)}">`).join(""));
        $status.text(ids.length ? `已拉取 ${ids.length} 个` : "没有返回可用模型，可手动填写");
    } catch (e) {
        $status.text(`拉取失败：${e?.message ?? e}`);
    } finally {
        $btn.prop("disabled", false);
    }
}

// 两套 API 配置共用的小卡片：下拉选 main/custom，custom 时展开 地址+Key+模型名+拉取按钮。
// 不写任何说明性文字，精简展示。
function renderLlmConfigBlock(role, label) {
    return `
    <div class="surgery-llm-block">
        <div class="surgery-llm-row">
            <span>${label}</span>
            <select id="surgery_llm_${role}_mode">
                <option value="main">跟随酒馆</option>
                <option value="custom">独立配置</option>
            </select>
        </div>
        <div id="surgery_llm_${role}_custom_box" class="surgery-llm-custom-box">
            <input type="text" id="surgery_llm_${role}_url" class="text_pole" placeholder="API 地址">
            <input type="password" id="surgery_llm_${role}_key" class="text_pole" autocomplete="off" placeholder="API Key">
            <div class="surgery-ref-row">
                <input type="text" id="surgery_llm_${role}_model" class="text_pole" list="surgery_llm_${role}_model_list" placeholder="模型名">
                <button id="surgery_llm_${role}_fetch" type="button" class="menu_button">拉取模型</button>
            </div>
            <datalist id="surgery_llm_${role}_model_list"></datalist>
            <span id="surgery_llm_${role}_status" class="surgery-llm-status"></span>
        </div>
    </div>`;
}

function wireLlmConfigBlock(role) {
    const settings = getSurgerySettings();
    const modeKey = `${role}ApiMode`;
    const urlKey = `${role}ApiUrl`;
    const keyKey = `${role}ApiKey`;
    const modelKey = `${role}ApiModel`;

    $(`#surgery_llm_${role}_mode`).val(settings[modeKey]);
    $(`#surgery_llm_${role}_url`).val(settings[urlKey]);
    $(`#surgery_llm_${role}_key`).val(settings[keyKey]);
    $(`#surgery_llm_${role}_model`).val(settings[modelKey]);

    const syncVisibility = () => {
        $(`#surgery_llm_${role}_custom_box`).toggle($(`#surgery_llm_${role}_mode`).val() === "custom");
    };
    syncVisibility();

    $(`#surgery_llm_${role}_mode`).on("change", function () {
        settings[modeKey] = $(this).val();
        getContext().saveSettingsDebounced();
        syncVisibility();
    });
    $(`#surgery_llm_${role}_url`).on("change", function () {
        settings[urlKey] = $(this).val().trim();
        getContext().saveSettingsDebounced();
    });
    $(`#surgery_llm_${role}_key`).on("change", function () {
        settings[keyKey] = $(this).val().trim();
        getContext().saveSettingsDebounced();
    });
    $(`#surgery_llm_${role}_model`).on("change", function () {
        settings[modelKey] = $(this).val().trim();
        getContext().saveSettingsDebounced();
    });
    $(`#surgery_llm_${role}_fetch`).on("click", () => fetchLlmModels(role));
}

function renderSettingsPanel() {
    const settings = getSurgerySettings();
    const html = `
    <div class="surgery-settings-block">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>缝合 Surgery</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <p>让本体帮你设计预设/世界书改动，定版后自动缝合，不用手动编辑 JSON。</p>
                <button id="surgery_open_panel" class="menu_button">
                    进入缝合模式
                </button>
                <label class="checkbox_label">
                    <input type="checkbox" id="surgery_toggle_wand" ${settings.showWandButton ? "checked" : ""}>
                    在魔法棒菜单里显示入口
                </label>
                <label class="checkbox_label">
                    <input type="checkbox" id="surgery_toggle_ball" ${settings.showFloatingBall ? "checked" : ""}>
                    显示悬浮球入口
                </label>
                <label class="checkbox_label">
                    <input type="checkbox" id="surgery_toggle_ref_entries" ${settings.showRefEntries ? "checked" : ""}>
                    面板里显示"参考条目"选择区
                </label>
                <p class="surgery-hint">API 设置已经挪到"缝合模式"面板里面了，打开面板右上角的齿轮就能找到。</p>
            </div>
        </div>
    </div>`;
    $("#extensions_settings2").append(html);
    $("#surgery_open_panel").on("click", openSurgeryModal);

    $("#surgery_toggle_wand").on("change", function () {
        settings.showWandButton = $(this).is(":checked");
        getContext().saveSettingsDebounced();
        applyWandButtonVisibility();
    });
    $("#surgery_toggle_ball").on("change", function () {
        settings.showFloatingBall = $(this).is(":checked");
        getContext().saveSettingsDebounced();
        applyFloatingBallVisibility();
    });
    $("#surgery_toggle_ref_entries").on("change", function () {
        settings.showRefEntries = $(this).is(":checked");
        getContext().saveSettingsDebounced();
    });
}

// ---------- 入口二：魔法棒菜单 ----------

function renderWandMenuButton() {
    const html = `
    <div id="surgery_wand_button" class="list-group-item flex-container flexGap5" title="进入缝合模式">
        <div class="fa-fw fa-solid fa-syringe extensionsMenuExtensionButton"></div>
        <span>缝合 Surgery</span>
    </div>`;
    $("#extensionsMenu").append(html);
    $("#surgery_wand_button").on("click", openSurgeryModal);
}

function applyWandButtonVisibility() {
    const settings = getSurgerySettings();
    $("#surgery_wand_button").toggle(!!settings.showWandButton);
}

// ---------- 入口三：悬浮球 ----------

function renderFloatingBall() {
    const html = `
    <div id="surgery_floating_ball" title="缝合 Surgery">
        <i class="fa-solid fa-syringe"></i>
    </div>`;
    $(document.body).append(html);
    wireFloatingBallDrag();
}

function wireFloatingBallDrag() {
    const $ball = $("#surgery_floating_ball");
    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    try {
        const saved = JSON.parse(localStorage.getItem("surgery_ball_pos") || "null");
        if (saved && typeof saved.left === "number" && typeof saved.top === "number") {
            $ball.css({ left: saved.left + "px", top: saved.top + "px", right: "auto", bottom: "auto" });
        }
    } catch (e) {
        // 忽略，用默认位置
    }

    function onPointerDown(e) {
        dragging = true;
        moved = false;
        const point = e.touches ? e.touches[0] : e;
        startX = point.clientX;
        startY = point.clientY;
        const offset = $ball.offset();
        startLeft = offset.left;
        startTop = offset.top;
        e.preventDefault();
    }

    function onPointerMove(e) {
        if (!dragging) return;
        const point = e.touches ? e.touches[0] : e;
        const dx = point.clientX - startX;
        const dy = point.clientY - startY;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
        $ball.css({ left: (startLeft + dx) + "px", top: (startTop + dy) + "px", right: "auto", bottom: "auto" });
    }

    function onPointerUp() {
        if (!dragging) return;
        dragging = false;
        if (moved) {
            const offset = $ball.offset();
            try {
                localStorage.setItem("surgery_ball_pos", JSON.stringify({ left: offset.left, top: offset.top }));
            } catch (e) {
                // 忽略存储失败
            }
        } else {
            openSurgeryModal();
        }
    }

    $ball.on("mousedown touchstart", onPointerDown);
    $(document).on("mousemove touchmove", onPointerMove);
    $(document).on("mouseup touchend", onPointerUp);
}

function applyFloatingBallVisibility() {
    const settings = getSurgerySettings();
    $("#surgery_floating_ball").toggle(!!settings.showFloatingBall);
}

// ---------- 弹窗：缝合模式主面板（预设永远在场 + 可选带一本世界书一起改）----------

let discussionLog = []; // {role: 'user'|'assistant', content: string}[]
let selectedRefPresetName = ""; // 引用参考：别的已保存预设
let selectedRefWorldForRef = ""; // 引用参考：别的已保存世界书
let targetWorldName = ""; // 本次真正要一起修改的世界书（可选）

function openSurgeryModal() {
    // 不走酒馆自己的 callGenericPopup 了：实测反馈它在有些主题/窄屏下弹窗没有
    // 自己独立的遮罩层，看起来像是跟下面原本的聊天输入框"叠在一起"，悬浮球也会
    // 透出来。
    //
    // 第一次改成自己拼的 position:fixed 全屏 div + 超高 z-index，结果又反馈"弹窗
    // 跑到背景那一层后面去了"——这是因为 z-index 只在"同一个层叠上下文"里才有意义，
    // 如果用户自己装的美化/主题 CSS 给 <body> 或者聊天区某个大容器加了
    // transform/filter/perspective 之类的属性，这个容器就会变成一个新的、独立的
    // 层叠上下文，里面的 position:fixed 子元素不管 z-index 给多大，都没法真正盖过
    // 容器外面的兄弟元素——问题根本不是"数值排序"，是"被关在了错的容器里"。
    //
    // 真正的解法（参考自己另外几个插件 duangduang/duangpet 里 dd-viewer 的做法，
    // 之前也踩过同样的坑，最后就是靠这个修好的）：用浏览器原生的 <dialog> 元素
    // 配合 .showModal()。原生 dialog 在"顶层"(top layer)渲染，这是浏览器单独
    // 维护的一层，天生盖在普通文档流/层叠上下文之上，不会被任何祖先元素的
    // transform/filter 影响，也不需要靠堆 z-index 数值去"赌"能不能盖住别的东西。
    $("#surgery_overlay").remove();

    const html = `
    <dialog id="surgery_overlay" class="surgery-overlay">
    <div class="surgery-modal">
        <div class="surgery-modal-header">
            <span class="surgery-modal-title">缝合</span>
            <div class="surgery-header-actions">
                <button id="surgery_settings_toggle" type="button" class="surgery-icon-btn" title="API 设置">
                    <i class="fa-solid fa-gear"></i>
                </button>
                <button id="surgery_close_modal" type="button" class="surgery-icon-btn" title="关闭">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
        </div>

        <div id="surgery_settings_panel" class="surgery-settings-panel" hidden>
            ${renderLlmConfigBlock("chat", "聊天")}
            ${renderLlmConfigBlock("finalize", "缝合")}
        </div>

        <details class="surgery-collapsible">
            <summary>世界书 / 参考条目</summary>
            <div class="surgery-section-title">一起修改的世界书</div>
            <select id="surgery_target_world_select">
                <option value="">-- 不涉及世界书，只改预设 --</option>
            </select>

            <div id="surgery_ref_entries_section">
                <div class="surgery-section-title">参考条目（只读，不会被修改）</div>
                <div class="surgery-ref-row">
                    <select id="surgery_ref_preset_select">
                        <option value="">-- 参考：某个已保存的预设 --</option>
                    </select>
                    <select id="surgery_ref_entry_select" disabled>
                        <option value="">-- 先选预设 --</option>
                    </select>
                </div>
                <div class="surgery-ref-row">
                    <select id="surgery_ref_world_select">
                        <option value="">-- 参考：某本已保存的世界书 --</option>
                    </select>
                    <select id="surgery_ref_world_entry_select" disabled>
                        <option value="">-- 先选世界书 --</option>
                    </select>
                </div>
            </div>

            <div class="surgery-section-title">正文上下文</div>
            <div class="surgery-ref-row surgery-chat-context-row">
                <label class="checkbox_label">
                    <input type="checkbox" id="surgery_include_chat_context">
                    带入最近
                </label>
                <input type="number" id="surgery_chat_context_count" class="text_pole" min="1" max="100" step="1">
                <span>条正文消息</span>
            </div>
        </details>

        <details class="surgery-collapsible">
            <summary>缝合记录</summary>
            <div id="surgery_apply_history"></div>
        </details>

        <div class="surgery-chat-area" id="surgery_chat_area"></div>

        <div class="surgery-footer-row">
            <textarea id="surgery_input" rows="2" placeholder="和本体讨论你想怎么改..."></textarea>
            <button id="surgery_send" class="menu_button">发送</button>
        </div>

        <div class="surgery-footer-row surgery-finalize-row">
            <button id="surgery_finalize" class="menu_button">缝合（定版）</button>
        </div>
    </div>
    </dialog>`;

    $("body").append(html);
    const dlg = document.getElementById("surgery_overlay");

    // 用 close 事件统一做收尾：不管是我们自己调用 dlg.close()，还是用户直接按了
    // Escape(原生 dialog 自带 Escape 关闭，会先后触发 cancel/close 事件)，都会
    // 走到这里，不用在两个地方各写一遍清理逻辑。
    dlg.addEventListener("close", function () {
        $(dlg).remove();
        $("body").removeClass("surgery-modal-open");
        applyFloatingBallVisibility();
    });

    $("body").addClass("surgery-modal-open");
    $("#surgery_floating_ball").hide();

    wireModalEvents();
    wireLlmConfigBlock("chat");
    wireLlmConfigBlock("finalize");
    populatePresetRefSelector();
    populateWorldSelectors();
    renderChatLog();
    renderApplyHistory();
    $("#surgery_ref_entries_section").toggle(!!getSurgerySettings().showRefEntries);

    // showModal() 把它放进浏览器原生的顶层(top layer)渲染，这一层天生盖在普通
    // 文档内容之上，不受任何祖先元素 transform/filter 造成的层叠上下文限制。
    // 兜底一下极老的内核确实不支持 <dialog> 的情况（现在主流浏览器都支持了）。
    if (typeof dlg.showModal === "function") {
        dlg.showModal();
    } else {
        dlg.setAttribute("open", "");
    }
}

function closeSurgeryModal() {
    const dlg = document.getElementById("surgery_overlay");
    if (dlg) {
        if (typeof dlg.close === "function" && dlg.open) {
            dlg.close(); // 会触发上面注册的 close 监听，统一做清理
        } else {
            $(dlg).remove();
            $("body").removeClass("surgery-modal-open");
            applyFloatingBallVisibility();
        }
    } else {
        $("body").removeClass("surgery-modal-open");
        applyFloatingBallVisibility();
    }
}

// 当前角色卡绑定的主世界书名（character.data.extensions.world，对照酒馆
// world-info.js 的 getCharBookCallback 确认这是"主要"lorebook 绑定字段）。
// 只用来给"一起修改的世界书"下拉提供一个默认值，不会自动改用户手动选的结果。
function getCurrentCharacterWorldName() {
    try {
        const context = getContext();
        const char = context.characters?.[context.characterId];
        return char?.data?.extensions?.world || "";
    } catch (e) {
        console.error("[surgery] 读取当前角色卡绑定世界书失败", e);
        return "";
    }
}

function wireModalEvents() {
    $(document).off("click", "#surgery_close_modal").on("click", "#surgery_close_modal", closeSurgeryModal);
    // 点遮罩本身(不是点卡片内部)也关闭，e.target 必须正好是遮罩这一层才算，
    // 不然点卡片内任何地方冒泡上去都会被误判成"点了外面"。
    $(document).off("click", "#surgery_overlay").on("click", "#surgery_overlay", function (e) {
        if (e.target.id === "surgery_overlay") closeSurgeryModal();
    });
    $(document).off("keydown.surgeryEsc").on("keydown.surgeryEsc", function (e) {
        if (e.key === "Escape" && $("#surgery_overlay").length) closeSurgeryModal();
    });
    $(document).off("click", "#surgery_send").on("click", "#surgery_send", onSend);
    $(document).off("click", "#surgery_finalize").on("click", "#surgery_finalize", onFinalize);
    $(document).off("click", "#surgery_settings_toggle").on("click", "#surgery_settings_toggle", function () {
        $("#surgery_settings_panel").toggle();
    });
    $(document).off("click", ".surgery-reroll-btn").on("click", ".surgery-reroll-btn", function () {
        const idx = Number($(this).data("idx"));
        if (!Number.isNaN(idx)) {
            onRerollLast(idx);
        }
    });
    $(document).off("click", ".surgery-ver-prev").on("click", ".surgery-ver-prev", function () {
        onSwitchVersion(Number($(this).data("idx")), -1);
    });
    $(document).off("click", ".surgery-ver-next").on("click", ".surgery-ver-next", function () {
        onSwitchVersion(Number($(this).data("idx")), 1);
    });
    $(document).off("click", ".surgery-apply-ver-btn").on("click", ".surgery-apply-ver-btn", function () {
        onApplyVersion(Number($(this).data("idx")));
    });
    $(document).off("click", ".surgery-history-rollback").on("click", ".surgery-history-rollback", function () {
        onRollbackHistory($(this).data("id"));
    });
    $(document).off("click", ".surgery-history-reapply").on("click", ".surgery-history-reapply", function () {
        onReapplyHistory($(this).data("id"));
    });
    $(document).off("change", "#surgery_ref_preset_select").on("change", "#surgery_ref_preset_select", onRefPresetChange);
    $(document).off("change", "#surgery_ref_world_select").on("change", "#surgery_ref_world_select", onRefWorldChange);
    $(document).off("change", "#surgery_target_world_select").on("change", "#surgery_target_world_select", function () {
        targetWorldName = $(this).val();
    });
    $(document).off("keydown", "#surgery_input").on("keydown", "#surgery_input", function (e) {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSend();
        }
    });

    const settings = getSurgerySettings();
    $("#surgery_include_chat_context").prop("checked", settings.includeChatContext);
    $("#surgery_chat_context_count").val(settings.chatContextCount);
    $(document).off("change", "#surgery_include_chat_context").on("change", "#surgery_include_chat_context", function () {
        settings.includeChatContext = $(this).is(":checked");
        getContext().saveSettingsDebounced();
    });
    $(document).off("change", "#surgery_chat_context_count").on("change", "#surgery_chat_context_count", function () {
        settings.chatContextCount = Math.max(1, Number($(this).val()) || DEFAULT_SETTINGS.chatContextCount);
        $(this).val(settings.chatContextCount);
        getContext().saveSettingsDebounced();
    });
}

// ---------- 下拉框：本次要改的世界书 + 参考预设 ----------

function getSavedPresetNames() {
    try {
        const context = getContext();
        const manager = context.getPresetManager("openai");
        if (!manager) return [];
        const { preset_names } = manager.getPresetList();
        return Object.keys(preset_names ?? {});
    } catch (e) {
        console.error("[surgery] 读取已保存预设列表失败", e);
        return [];
    }
}

function getPresetEntries(presetName) {
    try {
        const context = getContext();
        const manager = context.getPresetManager("openai");
        const preset = manager?.getCompletionPresetByName(presetName);
        return Array.isArray(preset?.prompts) ? preset.prompts : [];
    } catch (e) {
        console.error("[surgery] 读取预设条目失败", e);
        return [];
    }
}

function populatePresetRefSelector() {
    const list = getSavedPresetNames();
    const $sel = $("#surgery_ref_preset_select");
    $sel.find("option:not(:first)").remove();
    list.forEach((name) => {
        $sel.append(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
    });
}

function onRefPresetChange() {
    selectedRefPresetName = $("#surgery_ref_preset_select").val();
    const $entrySel = $("#surgery_ref_entry_select");
    $entrySel.find("option:not(:first)").remove();

    if (!selectedRefPresetName) {
        $entrySel.prop("disabled", true);
        return;
    }

    const entries = getPresetEntries(selectedRefPresetName);
    entries.forEach((entry) => {
        const label = entry.name || entry.identifier;
        $entrySel.append(`<option value="${escapeHtml(entry.identifier)}">${escapeHtml(label)}</option>`);
    });
    $entrySel.prop("disabled", entries.length === 0);
}

function getSavedWorldNames() {
    try {
        return getContext().getWorldInfoNames();
    } catch (e) {
        console.error("[surgery] 读取已保存世界书列表失败", e);
        return [];
    }
}

function populateWorldSelectors() {
    const list = getSavedWorldNames();

    // 还没手动选过世界书的话（比如刚打开面板，或者上次没选），默认选中当前
    // 角色卡自己绑定的那本世界书，省得每次都要自己从一长串列表里找。
    if (!targetWorldName) {
        const charWorld = getCurrentCharacterWorldName();
        if (charWorld && list.includes(charWorld)) {
            targetWorldName = charWorld;
        }
    }

    const $targetSel = $("#surgery_target_world_select");
    $targetSel.find("option:not(:first)").remove();
    list.forEach((name) => {
        $targetSel.append(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
    });
    $targetSel.val(targetWorldName);

    const $refSel = $("#surgery_ref_world_select");
    $refSel.find("option:not(:first)").remove();
    list.forEach((name) => {
        $refSel.append(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
    });
}

async function onRefWorldChange() {
    selectedRefWorldForRef = $("#surgery_ref_world_select").val();
    const $entrySel = $("#surgery_ref_world_entry_select");
    $entrySel.find("option:not(:first)").remove();

    if (!selectedRefWorldForRef) {
        $entrySel.prop("disabled", true);
        return;
    }

    const context = getContext();
    const data = await context.loadWorldInfo(selectedRefWorldForRef);
    const entries = Object.values(data?.entries ?? {});
    entries.forEach((entry) => {
        const label = entry.comment || (Array.isArray(entry.key) ? entry.key.join("/") : entry.uid);
        $entrySel.append(`<option value="${entry.uid}">${escapeHtml(label)}</option>`);
    });
    $entrySel.prop("disabled", entries.length === 0);
}

// ---------- 讨论区：聊天气泡 + markdown 渲染 ----------

function renderMarkdown(text) {
    try {
        const converter = new window.showdown.Converter({ simpleLineBreaks: true });
        return converter.makeHtml(text ?? "");
    } catch (e) {
        console.warn("[surgery] markdown 渲染失败，回退为纯文本", e);
        return escapeHtml(text ?? "").replace(/\n/g, "<br>");
    }
}

// 本体的回复取"当前激活版本"的文本；用户消息就是普通字符串。
function getMessageActiveText(msg) {
    if (msg.role !== "assistant") return msg.content ?? "";
    return msg.versions?.[msg.activeIndex] ?? "";
}

function renderChatLog() {
    const $area = $("#surgery_chat_area");
    $area.empty();
    const lastIdx = discussionLog.length - 1;
    discussionLog.forEach((msg, idx) => {
        const isUser = msg.role === "user";
        const activeText = getMessageActiveText(msg);
        const isEmpty = !isUser && !String(activeText).trim();
        const bubbleHtml = isUser
            ? escapeHtml(msg.content).replace(/\n/g, "<br>")
            : (isEmpty ? `<span class="surgery-empty-reply">（空回复）</span>` : renderMarkdown(activeText));

        // 只有本体最后一条回复给"重roll"(生成新版本)；跟酒馆自己的消息swipe一样，
        // 多个版本之间可以用左右箭头切换对比，不会把之前几版覆盖掉。
        const isLastAssistant = !isUser && idx === lastIdx;
        const versionCount = isUser ? 0 : (msg.versions?.length ?? 1);
        const versionNav = (!isUser && versionCount > 1)
            ? `<div class="surgery-version-nav">
                 <button type="button" class="surgery-ver-prev" data-idx="${idx}" title="上一版"><i class="fa-solid fa-chevron-left"></i></button>
                 <span>${msg.activeIndex + 1}/${versionCount}</span>
                 <button type="button" class="surgery-ver-next" data-idx="${idx}" title="下一版"><i class="fa-solid fa-chevron-right"></i></button>
               </div>`
            : "";
        const rerollBtn = isLastAssistant
            ? `<button type="button" class="surgery-reroll-btn" data-idx="${idx}" title="重新生成一个新版本"><i class="fa-solid fa-rotate-right"></i></button>`
            : "";
        const applyBtn = (!isUser && msg.finalize)
            ? `<button type="button" class="surgery-apply-ver-btn" data-idx="${idx}" title="提取并应用这一版的 patch"><i class="fa-solid fa-syringe"></i> 应用这版</button>`
            : "";

        $area.append(`
            <div class="surgery-bubble-row ${isUser ? "user" : "assistant"}">
                <div class="surgery-bubble-col">
                    <div class="surgery-bubble ${isUser ? "user" : "assistant"}">${bubbleHtml}</div>
                    ${(versionNav || applyBtn) ? `<div class="surgery-bubble-tools">${versionNav}${applyBtn}</div>` : ""}
                </div>
                ${rerollBtn}
            </div>
        `);
    });
    $area.scrollTop($area[0]?.scrollHeight ?? 0);
}

// 重新生成讨论区里本体的最后一条回复，生成一个新版本追加进去(不覆盖旧版本，
// 可以用版本切换箭头前后对比哪版效果更好)。如果这条消息是"定版"类型，新版本
// 生成后也会照常走一遍提取/校验/预览流程。
async function onRerollLast(idx) {
    const target = discussionLog[idx];
    if (!target || target.role !== "assistant") return;
    await generateAndAppendReply(!!target.finalize, idx);
}

// 切换某条本体回复当前显示的是第几个版本（纯本地操作，不会重新请求）。
function onSwitchVersion(idx, delta) {
    const msg = discussionLog[idx];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.versions)) return;
    const next = msg.activeIndex + delta;
    if (next < 0 || next >= msg.versions.length) return;
    msg.activeIndex = next;
    renderChatLog();
}

// 手动对"当前显示的这一版"定版回复重新跑一遍提取 patch→校验→预览→应用，
// 不需要重新生成。配合版本切换，可以在几个版本间对比后挑一个真正应用。
async function onApplyVersion(idx) {
    const msg = discussionLog[idx];
    if (!msg || msg.role !== "assistant") return;
    const content = getMessageActiveText(msg);
    await runFinalizeFlowForContent(content);
}

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function onSend() {
    const input = $("#surgery_input").val()?.trim();
    if (!input) return;

    discussionLog.push({ role: "user", content: input });
    $("#surgery_input").val("");
    renderChatLog();

    await generateAndAppendReply(false);
}

// 请求一次回复并追加进讨论记录；finalize=true 时额外跑一遍"定版"该有的
// 提取 patch → 校验 → 预览确认 → 写回流程。onSend / onFinalize / 重roll
// 共用这一份逻辑，保证三处行为一致。
// rerollIdx 不传 = 正常发一条新消息；传了 = 给 discussionLog[rerollIdx] 这条
// 已存在的本体回复追加一个新版本(不覆盖旧版本)，并把它设为当前显示的版本。
async function generateAndAppendReply(finalize, rerollIdx) {
    const $sendBtn = $("#surgery_send");
    const $finalizeBtn = $("#surgery_finalize");
    $sendBtn.prop("disabled", true);
    $finalizeBtn.prop("disabled", true);
    if (finalize) {
        $finalizeBtn.text("生成中...");
    } else {
        $sendBtn.text("思考中...");
    }

    let reply;
    try {
        reply = await askHonbun({ finalize });
    } catch (e) {
        console.error("[surgery] 请求失败", e);
        alert(`请求失败：${e?.message ?? e}`);
        return;
    } finally {
        $sendBtn.prop("disabled", false).text("发送");
        $finalizeBtn.prop("disabled", false).text("缝合（定版）");
    }

    if (rerollIdx !== undefined && discussionLog[rerollIdx]?.role === "assistant") {
        const msg = discussionLog[rerollIdx];
        msg.versions.push(reply);
        msg.activeIndex = msg.versions.length - 1;
        msg.finalize = !!finalize;
    } else {
        discussionLog.push({ role: "assistant", versions: [reply], activeIndex: 0, finalize: !!finalize });
    }
    renderChatLog();

    if (finalize) {
        await runFinalizeFlowForContent(reply);
    }
}

// 提取 patch→校验→预览确认→应用+记录缝合记录，这一整套流程本体回复生成后
// 自动跑一次，也可以在讨论区历史里对着某条定版回复的某个版本手动点"应用这版"
// 再跑一次(不用重新请求模型)。
async function runFinalizeFlowForContent(content) {
    const patch = extractPatchFromReply(content);
    if (!patch || !Array.isArray(patch.ops)) {
        alert("没能从回复里提取到合法的结构化 patch（没有 ```json 代码块，或者格式不对，也可能是空回复）。可以点重roll按钮再试一次，或者在讨论区追问一句「请按格式重新输出」。");
        return;
    }

    const validation = await validatePatch(patch);
    if (!validation.ok) {
        alert(`校验未通过：${validation.reason}`);
        return;
    }

    const preview = patch.ops.map((op, i) => {
        const where = op.target === "worldbook" ? (op.uid ?? "(新建)") : (op.identifier || "(新建)");
        return `${i + 1}. [${op.target}/${op.action}] ${where} ${op.name || op.comment || ""}`;
    }).join("\n");
    const confirmed = confirm(`即将执行以下改动，确认缝合吗？\n\n${preview}`);
    if (!confirmed) return;

    try {
        await applyPatchWithHistory(patch, preview);
        alert("缝合完成。");
    } catch (e) {
        console.error("[surgery] 应用 patch 失败", e);
        alert(`应用失败：${e?.message ?? e}`);
    }
}

async function getSelectedRefEntryTexts() {
    const parts = [];

    const presetEntryId = $("#surgery_ref_entry_select").val();
    if (presetEntryId && selectedRefPresetName) {
        const entries = getPresetEntries(selectedRefPresetName);
        const entry = entries.find((e) => e.identifier === presetEntryId);
        if (entry) {
            parts.push(`【参考：预设「${selectedRefPresetName}」里的条目「${entry.name || entry.identifier}」】\nrole: ${entry.role}\n内容:\n${entry.content ?? ""}`);
        }
    }

    const worldEntryUid = $("#surgery_ref_world_entry_select").val();
    if (worldEntryUid && selectedRefWorldForRef) {
        const context = getContext();
        const data = await context.loadWorldInfo(selectedRefWorldForRef);
        const entry = data?.entries?.[worldEntryUid];
        if (entry) {
            parts.push(`【参考：世界书「${selectedRefWorldForRef}」里的条目「${entry.comment || worldEntryUid}」】\nkey: ${(entry.key ?? []).join(", ")}\n内容:\n${entry.content ?? ""}`);
        }
    }

    return parts;
}

function truncatePreview(text, maxLen = 150) {
    if (!text) return "(空)";
    const oneLine = String(text).replace(/\s+/g, " ").trim();
    return oneLine.length > maxLen ? oneLine.slice(0, maxLen) + "…" : oneLine;
}

// 可选：把酒馆正文最近 N 条消息也塞进上下文，让本体知道"剧情目前发展到哪了/
// 当前预设实际跑出来的效果是什么样"，而不是只看得到预设结构本身。默认关闭，
// 用户在面板里勾选"带入最近正文"才会用到。每条消息截断避免太长吃爆上下文。
function buildRecentChatContext(count) {
    try {
        const context = getContext();
        const chatArr = Array.isArray(context.chat) ? context.chat : [];
        if (!chatArr.length) return "";
        const recent = chatArr.filter((m) => !m?.is_system).slice(-Math.max(1, count));
        if (!recent.length) return "";
        const lines = recent.map((m) => {
            const speaker = m.is_user ? "用户" : (m.name || "角色");
            return `${speaker}: ${truncatePreview(m.mes, 300)}`;
        });
        return `【最近 ${lines.length} 条正文消息，仅供参考当前剧情/变量实际效果，不要在里面扮演或续写】\n${lines.join("\n")}`;
    } catch (e) {
        console.error("[surgery] 读取正文聊天记录失败", e);
        return "";
    }
}

async function buildCurrentStructureSummary() {
    const context = getContext();
    const parts = [];

    const prompts = context.chatCompletionSettings?.prompts ?? [];
    const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter) ?? [];
    const enabledMap = new Map(order.map((e) => [e.identifier, e.enabled]));
    const presetList = prompts.map((p) => {
        const enabled = enabledMap.has(p.identifier) ? (enabledMap.get(p.identifier) ? "已启用" : "未启用") : "(不在当前order里)";
        return `- identifier: ${p.identifier} | name: ${p.name || "(无标题)"} | role: ${p.role} | 开关: ${enabled}\n  内容片段: ${truncatePreview(p.content)}`;
    }).join("\n");
    parts.push(
        `当前正在使用的预设条目清单（identifier 必须从这里面选，不能自己编）。注意看每条的"内容片段"，` +
        `模仿这份预设内部已有的写法习惯（比如分阶段标题、往变量里写结果的语法等），不要自创不一样的风格。` +
        `如果看到"未启用"的条目很像是专门留出来给你填内容用的空位/备用槽，优先考虑用 update 把内容写进去再启用它，` +
        `而不是另外 insert 一条新的：\n${presetList || "(当前预设条目为空)"}`
    );

    if (targetWorldName) {
        const data = await context.loadWorldInfo(targetWorldName);
        const entries = Object.values(data?.entries ?? {});
        const worldList = entries.map((e) => `- uid: ${e.uid} | comment: ${e.comment || "(无标题)"} | key: ${(e.key ?? []).join(",")}`).join("\n");
        parts.push(`本次要一起修改的世界书是「${targetWorldName}」，其条目清单（uid 必须从这里面选，不能自己编）：\n${worldList || "(该世界书条目为空)"}`);
    } else {
        parts.push("本次没有选定要修改的世界书，如果讨论中发现确实需要改世界书，请先提醒用户在面板里选一本。");
    }

    return parts.join("\n\n");
}

async function askHonbun({ finalize }) {
    const context = getContext();

    const structureSummary = await buildCurrentStructureSummary();
    const refTexts = await getSelectedRefEntryTexts();
    const settingsForContext = getSurgerySettings();
    const recentChatText = settingsForContext.includeChatContext
        ? buildRecentChatContext(settingsForContext.chatContextCount)
        : "";

    const systemParts = [
        "你现在是在帮用户直接设计 SillyTavern 的预设/世界书改动方案，不要扮演任何角色，不要代入人设，正常用中文和用户讨论即可。",
        structureSummary,
        ...refTexts,
    ];
    if (recentChatText) {
        systemParts.push(recentChatText);
    }
    if (finalize) {
        systemParts.push(PATCH_RULES);
    }

    const messages = [
        { role: "system", content: systemParts.join("\n\n") },
        ...discussionLog.map((m) => ({ role: m.role, content: getMessageActiveText(m) })),
    ];

    // 聊天(讨论)和缝合(定版)各自读自己那一套 API 配置，互不影响——比如平时讨论
    // 想用跟随酒馆的模型，定版那一下想换成另一个模型单独跑。
    const settings = getSurgerySettings();
    const role = finalize ? "finalize" : "chat";

    if (settings[`${role}ApiMode`] === "custom") {
        return await requestViaCustomApi(messages, settings, role);
    }

    // 默认路径：走当前酒馆正在使用的那个连接（跟你平时聊天同一个后端/模型）。
    const reply = await context.generateRaw({
        prompt: messages,
        quietToLoud: false,
    });

    return typeof reply === "string" ? reply : JSON.stringify(reply);
}

// 独立配置：直接打酒馆后端同一条 /api/backends/chat-completions/generate 通路，
// 用 chat_completion_source: "custom" 把地址/Key/模型名当成一个 OpenAI 兼容接口来用
// （跟拾帧 qlRequestLlmTagViaCustomApi 完全同一个做法，对照过
// src/endpoints/backends/chat-completions.js 确认这是酒馆后端本来就支持的用法，
// 不是绕过酒馆自己拼协议直连）。Claude 官方地址也能填这里：酒馆后端对
// chat_completion_source: "custom" 走的是通用 OpenAI 协议转发，所以地址要填
// 该服务商自己的 OpenAI 兼容端点，不是 Claude 原生协议端点。
async function requestViaCustomApi(messages, settings, role) {
    const url = String(settings[`${role}ApiUrl`] || "").trim().replace(/\/$/, "");
    const model = String(settings[`${role}ApiModel`] || "").trim();
    if (!url || !model) {
        throw new Error("独立配置未填写完整（缺 API 地址或模型名），请先去面板里的齿轮设置填好");
    }
    const body = {
        chat_completion_source: "custom",
        custom_url: url,
        custom_include_headers: JSON.stringify({ Authorization: `Bearer ${settings[`${role}ApiKey`] || ""}` }),
        model,
        messages,
        temperature: 1,
        max_tokens: 4096,
        stream: false,
        tool_choice: "none",
        presence_penalty: 0,
        frequency_penalty: 0,
    };
    const resp = await fetch("/api/backends/chat-completions/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getContext().getRequestHeaders() },
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(`独立API请求失败(${resp.status})：${text.slice(0, 200)}`);
    }
    const data = await resp.json();
    const content = String(data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text || data?.content || "").trim();
    if (!content) {
        throw new Error("独立API返回空内容");
    }
    return content;
}

// ---------- 缝合（定版）----------

async function onFinalize() {
    if (discussionLog.length === 0) {
        alert("还没开始讨论，先聊几句再定版吧。");
        return;
    }
    await generateAndAppendReply(true);
}

function extractPatchFromReply(reply) {
    const match = reply.match(/```json\s*([\s\S]*?)```/);
    if (!match) return null;
    try {
        return JSON.parse(match[1]);
    } catch (e) {
        console.warn("[surgery] JSON 解析失败", e, match[1]);
        return null;
    }
}

async function validatePatch(patch) {
    const context = getContext();
    const prompts = context.chatCompletionSettings?.prompts ?? [];
    const validPresetIds = new Set(prompts.map((p) => p.identifier));

    let worldData = null;
    let validWorldUids = new Set();
    if (targetWorldName) {
        worldData = await context.loadWorldInfo(targetWorldName);
        validWorldUids = new Set(Object.keys(worldData?.entries ?? {}).map(Number));
    }
    const validPositions = ["before_char", "after_char", "an_top", "an_bottom", "at_depth"];

    for (const op of patch.ops) {
        if (!["preset", "worldbook"].includes(op.target)) {
            return { ok: false, reason: `op 缺少合法的 target 字段（preset/worldbook），当前是「${op.target}」` };
        }

        if (op.target === "preset") {
            if ((op.action === "update" || op.action === "delete") && !validPresetIds.has(op.identifier)) {
                return { ok: false, reason: `identifier「${op.identifier}」在当前预设里不存在，本体可能编造了位置` };
            }
            if (op.action === "insert") {
                if (!op.anchor || !validPresetIds.has(op.anchor)) {
                    return { ok: false, reason: `insert 操作给的锚点 identifier「${op.anchor}」不存在` };
                }
                if (!["before", "after"].includes(op.anchor_position)) {
                    return { ok: false, reason: `anchor_position 必须是 before 或 after，当前是「${op.anchor_position}」` };
                }
            }
        } else {
            if (!targetWorldName) {
                return { ok: false, reason: "patch 里有 worldbook 的改动，但面板里没有选定要修改的世界书" };
            }
            if ((op.action === "update" || op.action === "delete") && !validWorldUids.has(Number(op.uid))) {
                return { ok: false, reason: `uid「${op.uid}」在世界书「${targetWorldName}」里不存在` };
            }
            if (op.position && !validPositions.includes(op.position)) {
                return { ok: false, reason: `position「${op.position}」不是合法值` };
            }
        }
    }
    return { ok: true };
}

function mapWorldPosition(position) {
    switch (position) {
        case "before_char": return world_info_position.before;
        case "after_char": return world_info_position.after;
        case "an_top": return world_info_position.ANTop;
        case "an_bottom": return world_info_position.ANBottom;
        case "at_depth": return world_info_position.atDepth;
        default: return world_info_position.before;
    }
}

// ---------- 缝合记录：回退/重新应用 ----------
// 只存在内存里，不跨页面刷新持久化（这是"这次缝合会话"内的操作记录，不是要
// 长期保留的数据，刷新页面/重开面板会清空，README 里会注明）。每次真正写入
// 预设/世界书之前，先把当前内容整个深拷贝存一份快照；回退=把快照原样写回去，
// 不用去反推每个字段应该怎么改回来，更可靠也更简单。
let applyHistory = [];
const APPLY_HISTORY_LIMIT = 8;

function summarizePatchOps(patch) {
    return patch.ops.map((op) => {
        const where = op.target === "worldbook" ? (op.uid ?? "新建") : (op.identifier || "新建");
        return `[${op.target}/${op.action}] ${where}`;
    }).join("；");
}

async function captureSnapshotBeforeApply(patch) {
    const context = getContext();
    const snapshot = { presetSnapshot: null, worldSnapshot: null };

    if (patch.ops.some((op) => op.target === "preset")) {
        const settings = context.chatCompletionSettings;
        const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
        snapshot.presetSnapshot = {
            prompts: structuredClone(settings.prompts ?? []),
            order: structuredClone(order ?? []),
        };
    }

    if (patch.ops.some((op) => op.target === "worldbook") && targetWorldName) {
        const data = await context.loadWorldInfo(targetWorldName);
        snapshot.worldSnapshot = {
            worldName: targetWorldName,
            entries: structuredClone(data?.entries ?? {}),
        };
    }

    return snapshot;
}

async function applyPatchWithHistory(patch, label) {
    const snapshot = await captureSnapshotBeforeApply(patch);
    await applyPatch(patch);
    applyHistory.unshift({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        time: new Date().toLocaleString(),
        label: label || summarizePatchOps(patch),
        patch,
        snapshot,
    });
    if (applyHistory.length > APPLY_HISTORY_LIMIT) {
        applyHistory.length = APPLY_HISTORY_LIMIT;
    }
    renderApplyHistory();
}

function renderApplyHistory() {
    const $box = $("#surgery_apply_history");
    if (!$box.length) return;
    if (applyHistory.length === 0) {
        $box.html(`<p class="surgery-hint">还没有缝合记录。</p>`);
        return;
    }
    $box.html(applyHistory.map((entry) => `
        <div class="surgery-history-entry">
            <div class="surgery-history-meta">${escapeHtml(entry.time)}</div>
            <div class="surgery-history-label">${escapeHtml(entry.label)}</div>
            <div class="surgery-history-actions">
                <button type="button" class="menu_button surgery-history-rollback" data-id="${entry.id}">回退</button>
                <button type="button" class="menu_button surgery-history-reapply" data-id="${entry.id}">重新应用</button>
            </div>
        </div>
    `).join(""));
}

// 回退：把这次缝合之前拍的快照原样写回去，相当于撤销这一次（以及这之后没经过
// 快照保护的任何手动改动也会被覆盖——所以只在确实想整体退回那个时间点时用）。
async function onRollbackHistory(id) {
    const entry = applyHistory.find((e) => e.id === id);
    if (!entry) return;
    if (!confirm(`回退到「${entry.label}」之前的状态？这会覆盖掉之后的改动。`)) return;

    const context = getContext();
    try {
        if (entry.snapshot.presetSnapshot) {
            const settings = context.chatCompletionSettings;
            const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
            settings.prompts.splice(0, settings.prompts.length, ...structuredClone(entry.snapshot.presetSnapshot.prompts));
            order.splice(0, order.length, ...structuredClone(entry.snapshot.presetSnapshot.order));
            await promptManager.saveServiceSettings();
            promptManager.render(false);
            const presetName = settings.preset_settings_openai;
            if (presetName) {
                const presetBody = getChatCompletionPreset(settings);
                await context.getPresetManager("openai").savePreset(presetName, presetBody);
            }
        }
        if (entry.snapshot.worldSnapshot) {
            const { worldName, entries } = entry.snapshot.worldSnapshot;
            const data = await context.loadWorldInfo(worldName);
            data.entries = structuredClone(entries);
            await context.saveWorldInfo(worldName, data, true);
        }
        alert("已回退。");
    } catch (e) {
        console.error("[surgery] 回退失败", e);
        alert(`回退失败：${e?.message ?? e}`);
    }
}

// 重新应用：把这条记录当初的 patch 原样再跑一次（会先拍一份"重新应用之前"的新
// 快照，所以这个操作本身也能再被回退）。
async function onReapplyHistory(id) {
    const entry = applyHistory.find((e) => e.id === id);
    if (!entry) return;
    if (!confirm(`重新应用「${entry.label}」？`)) return;
    try {
        await applyPatchWithHistory(entry.patch, `重新应用：${entry.label}`);
        alert("已重新应用。");
    } catch (e) {
        console.error("[surgery] 重新应用失败", e);
        alert(`重新应用失败：${e?.message ?? e}`);
    }
}

async function applyPatch(patch) {
    const context = getContext();

    const presetOps = patch.ops.filter((op) => op.target === "preset");
    const worldOps = patch.ops.filter((op) => op.target === "worldbook");

    if (presetOps.length > 0) {
        const settings = context.chatCompletionSettings;
        const prompts = settings.prompts;
        // 用酒馆自己的 PromptManager 实例操作，而不是手搓对象——这样新条目的字段
        // （system_prompt/marker/enabled 等默认值）和插入到 order 列表的方式，跟你在
        // UI 里手动点"New Prompt"得到的结果完全一致，不会出现"格式不一样"的新条目。
        const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);

        for (const op of presetOps) {
            if (op.action === "delete") {
                const idx = prompts.findIndex((p) => p.identifier === op.identifier);
                if (idx !== -1) prompts.splice(idx, 1);
                const oIdx = order.findIndex((e) => e.identifier === op.identifier);
                if (oIdx !== -1) order.splice(oIdx, 1);
            } else if (op.action === "update") {
                const target = prompts.find((p) => p.identifier === op.identifier);
                if (target) {
                    if (op.name !== undefined) target.name = op.name;
                    if (op.role !== undefined) target.role = op.role;
                    if (op.content !== undefined) target.content = op.content;
                }
                // "利用预设里现成的空/备用条目"场景：写完内容后顺手把它的开关状态也改了
                // （开关存在 order 列表里，不在条目对象本身上，所以要单独找）。
                if (op.enabled !== undefined) {
                    const orderEntry = order.find((e) => e.identifier === op.identifier);
                    if (orderEntry) orderEntry.enabled = !!op.enabled;
                }
            } else if (op.action === "insert") {
                const newIdentifier = promptManager.getUuidv4();
                const newPrompt = {};
                // updatePromptWithPromptEditForm 平时是从弹窗表单里读字段，这里直接给值；
                // addPrompt 内部会补上 system_prompt/enabled/marker 这些默认字段。
                newPrompt.name = op.name || "未命名条目";
                newPrompt.role = op.role || "system";
                newPrompt.content = op.content || "";
                promptManager.addPrompt(newPrompt, newIdentifier);

                // appendPrompt 默认插到最前面且 enabled:false，这里先用它拿到正确默认值，
                // 再按 anchor/anchor_position 挪到用户想要的位置。
                promptManager.appendPrompt(promptManager.getPromptById(newIdentifier), promptManager.activeCharacter);
                const insertedIdx = order.findIndex((e) => e.identifier === newIdentifier);
                if (insertedIdx !== -1) {
                    const [entry] = order.splice(insertedIdx, 1);
                    entry.enabled = op.enabled !== false;
                    const anchorIdx = order.findIndex((e) => e.identifier === op.anchor);
                    const insertAt = anchorIdx === -1 ? order.length : (op.anchor_position === "before" ? anchorIdx : anchorIdx + 1);
                    order.splice(insertAt, 0, entry);
                }
            }
        }

        await promptManager.saveServiceSettings();
        promptManager.render(false);

        const presetName = settings.preset_settings_openai;
        if (presetName) {
            const presetBody = getChatCompletionPreset(settings);
            await context.getPresetManager("openai").savePreset(presetName, presetBody);
        }
    }

    if (worldOps.length > 0 && targetWorldName) {
        const data = await context.loadWorldInfo(targetWorldName);

        for (const op of worldOps) {
            if (op.action === "delete") {
                delete data.entries[op.uid];
            } else if (op.action === "update") {
                const entry = data.entries[op.uid];
                if (entry) {
                    if (op.comment !== undefined) entry.comment = op.comment;
                    if (op.key !== undefined) entry.key = op.key;
                    if (op.content !== undefined) entry.content = op.content;
                    if (op.position !== undefined) entry.position = mapWorldPosition(op.position);
                    if (op.depth !== undefined) entry.depth = op.depth;
                    if (op.order !== undefined) entry.order = op.order;
                    if (op.disable !== undefined) entry.disable = op.disable;
                }
            } else if (op.action === "insert") {
                const entry = createWorldInfoEntry(targetWorldName, data);
                if (entry) {
                    entry.comment = op.comment || "未命名条目";
                    entry.key = op.key || [];
                    entry.content = op.content || "";
                    entry.position = mapWorldPosition(op.position);
                    if (op.depth !== undefined) entry.depth = op.depth;
                    if (op.order !== undefined) entry.order = op.order;
                    entry.disable = op.disable ?? false;
                }
            }
        }

        await context.saveWorldInfo(targetWorldName, data, true);
    }
}

// ---------- 入口 ----------

jQuery(async () => {
    renderSettingsPanel();
    renderWandMenuButton();
    renderFloatingBall();
    applyWandButtonVisibility();
    applyFloatingBallVisibility();
});
