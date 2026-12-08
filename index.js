// 缝合 Surgery —— 早期骨架 / 仅跑通面板，未接真实读写逻辑
// 当前阶段：先让插件能在酒馆里加载、弹出面板、模拟一次讨论+缝合的交互流程。
// 下面标了 [TODO: 待核实] 的地方，是需要对照用户实际那份酒馆源码确认的真实 API/数据结构，
// 现在先用占位实现，不影响面板本身能跑起来。

import { getContext } from "../../../extensions.js";

const MODULE_NAME = "surgery";

// ---------- 面板：设置区入口 ----------

function renderSettingsPanel() {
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
            </div>
        </div>
    </div>`;
    $("#extensions_settings2").append(html);
    $("#surgery_open_panel").on("click", openSurgeryModal);
}

// ---------- 弹窗：缝合模式主面板 ----------

let currentMode = "preset"; // 'preset' | 'worldbook'
let discussionLog = []; // {role: 'user'|'assistant', content: string}[]

function openSurgeryModal() {
    const html = `
    <div class="surgery-modal">
        <div class="surgery-tabs">
            <button id="surgery_tab_preset" class="menu_button active">预设</button>
            <button id="surgery_tab_worldbook" class="menu_button">世界书</button>
        </div>

        <div>
            <label>引用参考条目（可选）：</label>
            <select id="surgery_ref_preset_select">
                <option value="">-- 选择一个已保存的预设 --</option>
            </select>
            <select id="surgery_ref_entry_select" disabled>
                <option value="">-- 先选预设 --</option>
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

    // [TODO: 待核实] 用酒馆实际的弹窗系统替换这里（新版酒馆一般有 callGenericPopup 之类的封装）。
    // 先用最朴素的方式弹出，保证骨架能跑。
    if (typeof callGenericPopup === "function") {
        callGenericPopup(html, POPUP_TYPE.TEXT, "", { wide: true, large: true });
    } else {
        alert("占位：此环境下未找到酒馆弹窗 API，先用 alert 代替，后续接入真实弹窗。");
        console.log(html);
    }

    wireModalEvents();
    populatePresetRefSelector();
    renderChatLog();
}

function wireModalEvents() {
    $(document).off("click", "#surgery_tab_preset").on("click", "#surgery_tab_preset", () => switchMode("preset"));
    $(document).off("click", "#surgery_tab_worldbook").on("click", "#surgery_tab_worldbook", () => switchMode("worldbook"));
    $(document).off("click", "#surgery_send").on("click", "#surgery_send", onSend);
    $(document).off("click", "#surgery_finalize").on("click", "#surgery_finalize", onFinalize);
    $(document).off("change", "#surgery_ref_preset_select").on("change", "#surgery_ref_preset_select", onRefPresetChange);
}

function switchMode(mode) {
    currentMode = mode;
    $("#surgery_tab_preset").toggleClass("active", mode === "preset");
    $("#surgery_tab_worldbook").toggleClass("active", mode === "worldbook");
    // [TODO: 待核实] 世界书模式下，参考条目下拉框要换成"世界书列表"而不是"预设列表"
}

// ---------- 参考条目选择：读取已保存的预设/世界书 ----------

function getSavedPresetList() {
    // [TODO: 待核实] 这里需要读取酒馆里"所有已保存的预设"清单，
    // 真实实现应该从酒馆的预设管理相关数据里取，而不是写死。
    // 先占位返回空列表，保证 UI 跑通。
    try {
        const context = getContext();
        // 占位：实际字段名等确认酒馆源码后再接上
        return context?.presetList ?? [];
    } catch (e) {
        console.warn("[surgery] getSavedPresetList 占位实现，尚未接入真实数据", e);
        return [];
    }
}

function populatePresetRefSelector() {
    const list = getSavedPresetList();
    const $sel = $("#surgery_ref_preset_select");
    $sel.find("option:not(:first)").remove();
    list.forEach((name) => {
        $sel.append(`<option value="${name}">${name}</option>`);
    });
}

function onRefPresetChange() {
    const presetName = $("#surgery_ref_preset_select").val();
    const $entrySel = $("#surgery_ref_entry_select");
    $entrySel.find("option:not(:first)").remove();

    if (!presetName) {
        $entrySel.prop("disabled", true);
        return;
    }

    // [TODO: 待核实] 读取该预设的真实条目列表（identifier + 标题），填进下拉框
    const entries = getPresetEntries(presetName);
    entries.forEach((entry) => {
        $entrySel.append(`<option value="${entry.identifier}">${entry.name}</option>`);
    });
    $entrySel.prop("disabled", entries.length === 0);
}

function getPresetEntries(_presetName) {
    // [TODO: 待核实] 占位：返回空数组，真实实现要读取对应预设 JSON 的 prompts 数组
    return [];
}

// ---------- 讨论区：安静请求往返（占位） ----------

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

    const refEntry = getSelectedRefEntryPayload();
    const reply = await askHonbun({ discussionLog, refEntry, mode: currentMode, finalize: false });

    discussionLog.push({ role: "assistant", content: reply });
    renderChatLog();
}

function getSelectedRefEntryPayload() {
    const entryId = $("#surgery_ref_entry_select").val();
    if (!entryId) return null;
    // [TODO: 待核实] 真实实现：根据 entryId 取出完整条目内容，塞进 askHonbun 的上下文里
    return { identifier: entryId, content: "(占位：尚未接入真实条目内容)" };
}

async function askHonbun({ discussionLog, refEntry, mode, finalize }) {
    // [TODO: 待核实] 这是整个流程的核心：需要换成酒馆的"安静生成"调用
    // （不进聊天记录、走当前连接），并在 finalize=true 时额外要求输出结构化 patch。
    // 现在先返回一句占位文本，保证交互流程能跑通、方便先调 UI。
    void discussionLog;
    void refEntry;
    void mode;
    if (finalize) {
        return "(占位) 这里将来会是结构化 patch 的 JSON 代码块";
    }
    return "(占位回复) 真实接入后，这里会是本体的实际回答。";
}

// ---------- 缝合（定版）----------

async function onFinalize() {
    const refEntry = getSelectedRefEntryPayload();
    const reply = await askHonbun({ discussionLog, refEntry, mode: currentMode, finalize: true });

    const patch = extractPatchFromReply(reply);
    if (!patch) {
        alert("未能从回复里提取到结构化内容，占位阶段属于预期现象。");
        return;
    }

    const validation = validatePatch(patch, currentMode);
    if (!validation.ok) {
        alert(`校验未通过：${validation.reason}`);
        return;
    }

    const confirmed = confirm(`即将执行以下改动，确认缝合吗？\n\n${JSON.stringify(patch, null, 2)}`);
    if (!confirmed) return;

    applyPatch(patch, currentMode);
}

function extractPatchFromReply(reply) {
    // [TODO: 待核实] 真实实现：用正则抓代码块 ```json ... ``` 再 JSON.parse
    const match = reply.match(/```json\s*([\s\S]*?)```/);
    if (!match) return null;
    try {
        return JSON.parse(match[1]);
    } catch (e) {
        console.warn("[surgery] JSON 解析失败", e);
        return null;
    }
}

function validatePatch(_patch, _mode) {
    // [TODO: 待核实] 真实实现：核对 identifier/条目是否存在、字段是否齐全、position 是否合法
    return { ok: true };
}

function applyPatch(_patch, _mode) {
    // [TODO: 待核实] 真实实现：
    // - preset 模式：改内存里的预设对象（prompts/prompt_order），调酒馆保存预设的函数
    // - worldbook 模式：改内存里的世界书条目数组，调酒馆保存世界书的函数
    alert("占位：这一步将来会真正把改动写回预设/世界书并保存。");
}

// ---------- 入口 ----------

jQuery(async () => {
    renderSettingsPanel();
});
