// 缝合 Surgery —— 第一版真实对接（未实机验证，等待用户在真实酒馆里测试）
//
// 已核实的酒馆内部 API（对照 SillyTavern/SillyTavern release 分支源码确认，均为公开导出/getContext()
// 暴露的函数，不是内部私有实现）：
//   - 安静生成（不进聊天记录、不走当前角色人设）：script.js 的 generateRaw / generateRawData，
//     经 getContext().generateRaw 暴露。其 prompt 参数支持直接传一个 {role, content}[] 数组，
//     等价于"把一段对话原样发给后端"，不依赖酒馆当前聊天记录/世界书注入。
//   - 聊天补全(Chat Completion，包括 OpenAI 兼容/Gemini 等)预设的真实结构：
//     oai_settings（经 getContext().chatCompletionSettings 暴露）里的 .prompts（条目数组，
//     每条有 identifier/role/content/name/position/injection_depth/injection_order 等字段）
//     和 .prompt_order（按 identifier 排序+开关的数组）。这是本插件主要操作对象，因为用户的
//     预设走的是聊天补全类型。
//   - 读取"所有已保存的预设"：getContext().getPresetManager('openai').getPresetList()
//     返回 { presets: 数组, preset_names: {名字: 下标} }；取单个已保存预设的完整内容用
//     getCompletionPresetByName(name)。
//   - 写回单个预设：getPresetManager('openai').savePreset(name, presetBody) 会自动
//     POST /api/presets/save，这是酒馆自己更新预设文件的方式。presetBody 需要用
//     openai.js 导出的 getChatCompletionPreset(oai_settings) 生成（按酒馆内部字段映射表
//     筛出真正要存盘的字段，其中就包含 prompts/prompt_order，已核实）。
//   - 世界书：getContext().loadWorldInfo(name) / saveWorldInfo(name, data, true) 读写整本书，
//     数据结构是 { entries: { [uid]: entry } }；新增条目用 world-info.js 导出的
//     createWorldInfoEntry(name, data)，字段定义（key/comment/content/position/order/disable
//     等）已对照源码核实。
//
// 仍然要靠你实测确认的点（README 里也列了）：
//   - 真实酒馆里这套"安静生成"在你当前连接的后端(Gemini等)下，吐出来的内容是否真的不受
//     当前角色人设/世界书干扰——理论上 generateRaw 传数组时不会注入，但不同后端/配置下
//     行为可能有细节差异，需要你跑一次看输出。
//   - jsonSchema 这个参数只在部分后端（比如本地 TabbyAPI/llama.cpp 这类）生效，Gemini/多数
//     云端API 不一定支持，所以"逼它输出固定格式"主要还是靠文字规则+```json代码块这套笨办法，
//     jsonSchema 只是"如果后端支持就顺手加一层保险"。

import { getContext } from "../../../extensions.js";
import { getChatCompletionPreset } from "../../../openai.js";
import { createWorldInfoEntry, world_info_position } from "../../../world-info.js";

const MODULE_NAME = "surgery";

// ---------- 结构化输出的格式规则（讨论定版后追加的最后一条指令）----------

const PRESET_PATCH_RULES = `
接下来请把我们刚才讨论定下来的改动，转换成一份结构化 patch，用于程序自动处理，不要再用自然语言描述。

严格按以下格式输出，只允许一个 \`\`\`json 代码块，代码块外不要写任何文字：

\`\`\`json
{
  "ops": [
    {
      "action": "insert" | "update" | "delete",
      "identifier": "条目唯一标识，update/delete 时必须是下面真实存在的 identifier 之一；insert 时留空或随意填不会被使用",
      "anchor": "insert 时必填：要插在哪个已存在 identifier 的前面还是后面，二选一场景见 anchor_position",
      "anchor_position": "before" | "after",
      "role": "system" | "user" | "assistant",
      "name": "条目显示名称（给人看的标题，不是 identifier）",
      "content": "条目正文，变量/宏按原样写（比如 {{user}}、{{char}}）",
      "enabled": true
    }
  ]
}
\`\`\`

规则：
1. identifier 绝对不能凭空编造。update/delete 必须从"当前预设条目清单"里选已经存在的 identifier。
2. insert 必须给出 anchor（真实存在的 identifier）和 anchor_position，说明插在它前面还是后面。
3. 只输出真正要改的条目，没必要动的内容不要出现在 ops 里。
4. 不确定、没把握的改动，宁可少做，不要猜。
`;

const WORLDBOOK_PATCH_RULES = `
接下来请把我们刚才讨论定下来的改动，转换成一份结构化 patch，用于程序自动处理，不要再用自然语言描述。

严格按以下格式输出，只允许一个 \`\`\`json 代码块，代码块外不要写任何文字：

\`\`\`json
{
  "ops": [
    {
      "action": "insert" | "update" | "delete",
      "uid": "update/delete 时必须是下面真实存在的条目 uid 之一；insert 时留空",
      "comment": "条目标题/备注",
      "key": ["触发关键词1", "触发关键词2"],
      "content": "条目正文",
      "position": "before_char" | "after_char" | "an_top" | "an_bottom" | "at_depth",
      "depth": 4,
      "order": 100,
      "disable": false
    }
  ]
}
\`\`\`

规则：
1. uid 绝对不能凭空编造，update/delete 必须从"当前世界书条目清单"里选真实存在的 uid。
2. position 只能是列出的几个值之一；选 at_depth 时才需要填 depth，否则 depth 可省略。
3. 只输出真正要改的条目，没必要动的内容不要出现在 ops 里。
4. 不确定、没把握的改动，宁可少做，不要猜。
`;

// ---------- 入口：设置区面板 / 魔法棒菜单 / 悬浮球 ----------
// 三个入口都调用同一个 openSurgeryModal，互不依赖，装上后可以自由选用其中一种或多种。

const DEFAULT_SETTINGS = {
    showFloatingBall: true,
    showWandButton: true,
};

function getSurgerySettings() {
    const context = getContext();
    if (!context.extensionSettings[MODULE_NAME]) {
        context.extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    // 兼容旧版本设置缺字段的情况
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (context.extensionSettings[MODULE_NAME][key] === undefined) {
            context.extensionSettings[MODULE_NAME][key] = DEFAULT_SETTINGS[key];
        }
    }
    return context.extensionSettings[MODULE_NAME];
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
}

// ---------- 入口二：魔法棒菜单（输入框左侧那个魔法棒图标点开的菜单）----------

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

// ---------- 入口三：悬浮球（独立于扩展列表，可拖动，点击打开面板）----------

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

    // 读取上次拖动留下的位置（只存在本设备浏览器里，纯体验细节，不是需要跨设备同步的数据）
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

// ---------- 弹窗：缝合模式主面板 ----------

let currentMode = "preset"; // 'preset' | 'worldbook'
let discussionLog = []; // {role: 'user'|'assistant', content: string}[]
let selectedRefPresetName = "";
let selectedRefWorldName = "";

function openSurgeryModal() {
    const html = `
    <div class="surgery-modal">
        <div class="surgery-tabs">
            <button id="surgery_tab_preset" class="menu_button active">预设</button>
            <button id="surgery_tab_worldbook" class="menu_button">世界书</button>
        </div>

        <div id="surgery_ref_preset_row">
            <label>引用参考条目（可选，来自已保存的预设）：</label>
            <select id="surgery_ref_preset_select">
                <option value="">-- 选择一个已保存的预设 --</option>
            </select>
            <select id="surgery_ref_entry_select" disabled>
                <option value="">-- 先选预设 --</option>
            </select>
        </div>

        <div id="surgery_ref_world_row" style="display:none">
            <label>引用参考条目（可选，来自已保存的世界书）：</label>
            <select id="surgery_ref_world_select">
                <option value="">-- 选择一本已保存的世界书 --</option>
            </select>
            <select id="surgery_ref_world_entry_select" disabled>
                <option value="">-- 先选世界书 --</option>
            </select>
        </div>

        <div class="surgery-chat-area" id="surgery_chat_area"></div>

        <div class="surgery-footer-row">
            <textarea id="surgery_input" rows="2" placeholder="和本体讨论你想怎么改..."></textarea>
            <button id="surgery_send" class="menu_button">发送</button>
        </div>

        <div class="surgery-footer-row">
            <button id="surgery_finalize" class="menu_button">缝合（定版）</button>
        </div>
    </div>`;

    const context = getContext();
    if (typeof context.callGenericPopup === "function") {
        context.callGenericPopup(html, context.POPUP_TYPE.TEXT, "", { wide: true, large: true, allowVerticalScrolling: true });
    } else {
        console.error("[surgery] 未找到 callGenericPopup，弹窗系统可能跟当前酒馆版本不兼容");
        alert("弹窗系统异常，请检查控制台报错。");
        return;
    }

    wireModalEvents();
    switchMode(currentMode);
    renderChatLog();
}

function wireModalEvents() {
    $(document).off("click", "#surgery_tab_preset").on("click", "#surgery_tab_preset", () => switchMode("preset"));
    $(document).off("click", "#surgery_tab_worldbook").on("click", "#surgery_tab_worldbook", () => switchMode("worldbook"));
    $(document).off("click", "#surgery_send").on("click", "#surgery_send", onSend);
    $(document).off("click", "#surgery_finalize").on("click", "#surgery_finalize", onFinalize);
    $(document).off("change", "#surgery_ref_preset_select").on("change", "#surgery_ref_preset_select", onRefPresetChange);
    $(document).off("change", "#surgery_ref_world_select").on("change", "#surgery_ref_world_select", onRefWorldChange);
}

function switchMode(mode) {
    currentMode = mode;
    $("#surgery_tab_preset").toggleClass("active", mode === "preset");
    $("#surgery_tab_worldbook").toggleClass("active", mode === "worldbook");
    $("#surgery_ref_preset_row").toggle(mode === "preset");
    $("#surgery_ref_world_row").toggle(mode === "worldbook");

    if (mode === "preset") {
        populatePresetRefSelector();
    } else {
        populateWorldRefSelector();
    }
}

// ---------- 参考条目选择：预设 ----------

function getSavedPresetNames() {
    try {
        const context = getContext();
        const manager = context.getPresetManager("openai");
        if (!manager) return [];
        const { preset_names } = manager.getPresetList();
        // preset_names 对聊天补全(openai)类型是 {名字: 下标} 形式的对象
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

// ---------- 参考条目选择：世界书 ----------

function getSavedWorldNames() {
    try {
        const context = getContext();
        return context.getWorldInfoNames();
    } catch (e) {
        console.error("[surgery] 读取已保存世界书列表失败", e);
        return [];
    }
}

function populateWorldRefSelector() {
    const list = getSavedWorldNames();
    const $sel = $("#surgery_ref_world_select");
    $sel.find("option:not(:first)").remove();
    list.forEach((name) => {
        $sel.append(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
    });
}

async function onRefWorldChange() {
    selectedRefWorldName = $("#surgery_ref_world_select").val();
    const $entrySel = $("#surgery_ref_world_entry_select");
    $entrySel.find("option:not(:first)").remove();

    if (!selectedRefWorldName) {
        $entrySel.prop("disabled", true);
        return;
    }

    const context = getContext();
    const data = await context.loadWorldInfo(selectedRefWorldName);
    const entries = Object.values(data?.entries ?? {});
    entries.forEach((entry) => {
        const label = entry.comment || (Array.isArray(entry.key) ? entry.key.join("/") : entry.uid);
        $entrySel.append(`<option value="${entry.uid}">${escapeHtml(label)}</option>`);
    });
    $entrySel.prop("disabled", entries.length === 0);
}

// ---------- 讨论区：安静请求往返 ----------

function renderChatLog() {
    const $area = $("#surgery_chat_area");
    $area.empty();
    discussionLog.forEach((msg) => {
        $area.append(`<div class="surgery-chat-msg ${msg.role}"><b>${msg.role === "user" ? "你" : "本体"}：</b>${escapeHtml(msg.content)}</div>`);
    });
    $area.scrollTop($area[0]?.scrollHeight ?? 0);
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

    $("#surgery_send").prop("disabled", true).text("思考中...");
    try {
        const reply = await askHonbun({ finalize: false });
        discussionLog.push({ role: "assistant", content: reply });
        renderChatLog();
    } catch (e) {
        console.error("[surgery] 请求失败", e);
        alert(`请求失败：${e?.message ?? e}`);
    } finally {
        $("#surgery_send").prop("disabled", false).text("发送");
    }
}

async function getSelectedRefEntryText() {
    if (currentMode === "preset") {
        const entryId = $("#surgery_ref_entry_select").val();
        if (!entryId || !selectedRefPresetName) return null;
        const entries = getPresetEntries(selectedRefPresetName);
        const entry = entries.find((e) => e.identifier === entryId);
        if (!entry) return null;
        return `【参考：预设「${selectedRefPresetName}」里的条目「${entry.name || entry.identifier}」】\n` +
            `role: ${entry.role}\n内容:\n${entry.content ?? ""}`;
    } else {
        const uid = $("#surgery_ref_world_entry_select").val();
        if (!uid || !selectedRefWorldName) return null;
        const context = getContext();
        const data = await context.loadWorldInfo(selectedRefWorldName);
        const entry = data?.entries?.[uid];
        if (!entry) return null;
        return `【参考：世界书「${selectedRefWorldName}」里的条目「${entry.comment || uid}」】\n` +
            `key: ${(entry.key ?? []).join(", ")}\n内容:\n${entry.content ?? ""}`;
    }
}

async function buildCurrentStructureSummary() {
    const context = getContext();
    if (currentMode === "preset") {
        const prompts = context.chatCompletionSettings?.prompts ?? [];
        const list = prompts.map((p) => `- identifier: ${p.identifier} | name: ${p.name || "(无标题)"} | role: ${p.role}`).join("\n");
        return `当前正在使用的预设条目清单（identifier 必须从这里面选，不能自己编）：\n${list || "(当前预设条目为空)"}`;
    } else {
        // 世界书场景下，"当前"指用户在面板选的那本参考世界书；如果没选，就不知道要改哪本，提示本体先问清楚。
        if (!selectedRefWorldName) {
            return "注意：用户还没有在面板里选定要修改的世界书，如果讨论中需要确认改哪本/哪条，请直接问用户。";
        }
        const data = await context.loadWorldInfo(selectedRefWorldName);
        const entries = Object.values(data?.entries ?? {});
        const list = entries.map((e) => `- uid: ${e.uid} | comment: ${e.comment || "(无标题)"} | key: ${(e.key ?? []).join(",")}`).join("\n");
        return `当前要修改的世界书是「${selectedRefWorldName}」，其条目清单（uid 必须从这里面选，不能自己编）：\n${list || "(该世界书条目为空)"}`;
    }
}

async function askHonbun({ finalize }) {
    const context = getContext();

    const structureSummary = await buildCurrentStructureSummary();
    const refText = await getSelectedRefEntryText();

    const systemParts = [
        "你现在是在帮用户直接设计 SillyTavern 的预设/世界书改动方案，不要扮演任何角色，不要代入人设，正常用中文和用户讨论即可。",
        structureSummary,
    ];
    if (refText) systemParts.push(refText);
    if (finalize) {
        systemParts.push(currentMode === "preset" ? PRESET_PATCH_RULES : WORLDBOOK_PATCH_RULES);
    }

    const messages = [
        { role: "system", content: systemParts.join("\n\n") },
        ...discussionLog.map((m) => ({ role: m.role, content: m.content })),
    ];

    // 安静生成：不写入聊天记录，不依赖当前角色人设/世界书注入。
    // jsonSchema 只有部分后端支持，这里不强依赖它，主要靠上面的文字规则+```json代码块。
    const reply = await context.generateRaw({
        prompt: messages,
        quietToLoud: false,
    });

    return typeof reply === "string" ? reply : JSON.stringify(reply);
}

// ---------- 缝合（定版）----------

async function onFinalize() {
    if (discussionLog.length === 0) {
        alert("还没开始讨论，先聊几句再定版吧。");
        return;
    }

    $("#surgery_finalize").prop("disabled", true).text("生成中...");
    let reply;
    try {
        reply = await askHonbun({ finalize: true });
    } catch (e) {
        console.error("[surgery] 定版请求失败", e);
        alert(`定版请求失败：${e?.message ?? e}`);
        return;
    } finally {
        $("#surgery_finalize").prop("disabled", false).text("缝合（定版）");
    }

    discussionLog.push({ role: "assistant", content: reply });
    renderChatLog();

    const patch = extractPatchFromReply(reply);
    if (!patch || !Array.isArray(patch.ops)) {
        alert("没能从回复里提取到合法的结构化 patch（没有 ```json 代码块，或者格式不对）。可以在讨论区追问一句「请按格式重新输出」再试。");
        return;
    }

    const validation = await validatePatch(patch, currentMode);
    if (!validation.ok) {
        alert(`校验未通过：${validation.reason}`);
        return;
    }

    const preview = patch.ops.map((op, i) => `${i + 1}. [${op.action}] ${currentMode === "preset" ? (op.identifier || "(新建)") : (op.uid ?? "(新建)")} ${op.name || op.comment || ""}`).join("\n");
    const confirmed = confirm(`即将执行以下改动，确认缝合吗？\n\n${preview}`);
    if (!confirmed) return;

    try {
        await applyPatch(patch, currentMode);
        alert("缝合完成。");
    } catch (e) {
        console.error("[surgery] 应用 patch 失败", e);
        alert(`应用失败：${e?.message ?? e}`);
    }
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

async function validatePatch(patch, mode) {
    const context = getContext();

    if (mode === "preset") {
        const prompts = context.chatCompletionSettings?.prompts ?? [];
        const validIds = new Set(prompts.map((p) => p.identifier));
        for (const op of patch.ops) {
            if (op.action === "update" || op.action === "delete") {
                if (!validIds.has(op.identifier)) {
                    return { ok: false, reason: `identifier「${op.identifier}」在当前预设里不存在，本体可能编造了位置` };
                }
            }
            if (op.action === "insert") {
                if (!op.anchor || !validIds.has(op.anchor)) {
                    return { ok: false, reason: `insert 操作给的锚点 identifier「${op.anchor}」不存在` };
                }
                if (!["before", "after"].includes(op.anchor_position)) {
                    return { ok: false, reason: `anchor_position 必须是 before 或 after，当前是「${op.anchor_position}」` };
                }
            }
        }
        return { ok: true };
    } else {
        if (!selectedRefWorldName) {
            return { ok: false, reason: "没有选定要修改的世界书" };
        }
        const data = await context.loadWorldInfo(selectedRefWorldName);
        const validUids = new Set(Object.keys(data?.entries ?? {}).map(Number));
        const validPositions = ["before_char", "after_char", "an_top", "an_bottom", "at_depth"];
        for (const op of patch.ops) {
            if ((op.action === "update" || op.action === "delete") && !validUids.has(Number(op.uid))) {
                return { ok: false, reason: `uid「${op.uid}」在世界书「${selectedRefWorldName}」里不存在` };
            }
            if (op.position && !validPositions.includes(op.position)) {
                return { ok: false, reason: `position「${op.position}」不是合法值` };
            }
        }
        return { ok: true };
    }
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

async function applyPatch(patch, mode) {
    const context = getContext();

    if (mode === "preset") {
        const settings = context.chatCompletionSettings;
        const prompts = settings.prompts;
        const order = settings.prompt_order?.[0]?.order; // 简化：按第一个 order 列表操作，多角色场景后续再细化

        for (const op of patch.ops) {
            if (op.action === "delete") {
                const idx = prompts.findIndex((p) => p.identifier === op.identifier);
                if (idx !== -1) prompts.splice(idx, 1);
                if (order) {
                    const oIdx = order.findIndex((e) => e.identifier === op.identifier);
                    if (oIdx !== -1) order.splice(oIdx, 1);
                }
            } else if (op.action === "update") {
                const target = prompts.find((p) => p.identifier === op.identifier);
                if (target) {
                    if (op.name !== undefined) target.name = op.name;
                    if (op.role !== undefined) target.role = op.role;
                    if (op.content !== undefined) target.content = op.content;
                }
            } else if (op.action === "insert") {
                const newIdentifier = `surgery_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const newPrompt = {
                    identifier: newIdentifier,
                    name: op.name || "未命名条目",
                    role: op.role || "system",
                    content: op.content || "",
                    system_prompt: false,
                };
                prompts.push(newPrompt);

                if (order) {
                    const anchorIdx = order.findIndex((e) => e.identifier === op.anchor);
                    const insertAt = op.anchor_position === "before" ? anchorIdx : anchorIdx + 1;
                    order.splice(insertAt, 0, { identifier: newIdentifier, enabled: op.enabled !== false });
                }
            }
        }

        // 写回：先让内存状态落到一般设置里，再按聊天补全预设的真实字段表筛一遍，调用酒馆自己的保存接口。
        context.saveSettingsDebounced();
        const presetName = settings.preset_settings_openai;
        if (presetName) {
            const presetBody = getChatCompletionPreset(settings);
            await context.getPresetManager("openai").savePreset(presetName, presetBody);
        }
    } else {
        const data = await context.loadWorldInfo(selectedRefWorldName);

        for (const op of patch.ops) {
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
                const entry = createWorldInfoEntry(selectedRefWorldName, data);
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

        await context.saveWorldInfo(selectedRefWorldName, data, true);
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
