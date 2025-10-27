// js/services/chatApi.js
//
// 说明：前端与 FastAPI 对齐 —— /run 使用 requirement 字段；/status 统一出 status；
// 并将 422 的 detail 数组转成可读错误文本，避免 [object Object]。
// 还提供 DeepSeek 翻译（仅用于“中文直提交”场景）。
//
// 导出：
// - bridgeHealth()
// - runJobChinese(zhText, { modelId?, signal?, caseName? })
// - pollJob(jobId, { signal? })
// - downloadZipUrl(jobId)
// - （底层能力）runFoamAgent, getJobStatus, downloadResultZip, translateToEnglish, createChatCompletion
//
// 依赖配置：从 modelPresets.js 读取 BRIDGE_API（桥接地址/路径）与 DeepSeek 预设。

import { BRIDGE_API, getModelConfig } from "../config/modelPresets.js";

/* -------------------- 工具：错误与基础 HTTP -------------------- */

/** 把 FastAPI 的 ValidationError(detail) 或普通错误转成可读字符串 */
function stringifyFastApiError(data, res) {
  // detail: [{loc: [...], msg: "...", type: "..."}]
  if (Array.isArray(data?.detail) && data.detail.length) {
    return data.detail
      .map((e) => {
        const loc = Array.isArray(e?.loc) ? e.loc.join(".") : "";
        const msg = e?.msg || e?.type || "validation error";
        return loc ? `${loc}: ${msg}` : msg;
      })
      .join("; ");
  }
  if (typeof data?.detail === "string") return data.detail;
  if (typeof data?.message === "string") return data.message;
  const code = res?.status ? `${res.status} ${res.statusText || ""}`.trim() : "";
  return code || "Request failed";
}

/** fetch JSON：容错解析 + 统一错误信息 */
async function fetchJSON(url, init) {
  const res = await fetch(url, init);
  let raw = null;
  try {
    raw = await res.text();
  } catch (_) {
    /* ignore */
  }

  let data = null;
  if (raw && raw.length) {
    try {
      data = JSON.parse(raw);
    } catch {
      // 后端偶发返回非 JSON；保留 raw 以便定位
      data = null;
    }
  }

  if (!res.ok) {
    throw new Error(stringifyFastApiError(data, res));
  }
  return data;
}

/* -------------------- FastAPI 桥接：健康/提交/状态/下载 -------------------- */

/** GET /health */
export async function bridgeHealth() {
  const url = `${BRIDGE_API.baseUrl}${BRIDGE_API.paths.health}`;
  return fetchJSON(url);
}

/**
 * POST /run
 * 写入 user_requirement.txt 并启动 Foam-Agent 主流程
 * @param {object} opts
 *  - prompt {string}   英文需求（必填）
 *  - case_name {string} 任务别名（可选）
 * @return {Promise<{job_id:string}>}
 */
export async function runFoamAgent(opts) {
  const { prompt, case_name } = opts || {};
  if (!prompt || !prompt.trim()) {
    throw new Error("runFoamAgent: 缺少英文需求 prompt。");
  }

  const url = `${BRIDGE_API.baseUrl}${BRIDGE_API.paths.run}`;
  // 按 bridge.py 的 RunRequest(requirement, case_name?) 结构发送
  const body = { requirement: prompt.trim() };
  if (case_name && String(case_name).trim()) body.case_name = String(case_name).trim();

  return fetchJSON(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

/**
 * GET /status/{job_id}
 * 后端返回 { state: running|finished|failed, returncode, log_tail, zip, ... }
 * 这里统一映射为 { status: queued|running|succeeded|failed, message?, downloadUrl? }
 */
export async function getJobStatus(jobId, options = {}) {
  if (!jobId) throw new Error("getJobStatus: 缺少 jobId。");
  const url = `${BRIDGE_API.baseUrl}${BRIDGE_API.paths.status}/${encodeURIComponent(jobId)}`;
  const data = await fetchJSON(url, { signal: options.signal });

  // 映射
  const map = { running: "running", finished: "succeeded", failed: "failed", queued: "queued" };
  const status = data?.status || map[data?.state] || "running";

  // 从日志尾部提取最后一行非空文本，作为 message
  let message = "";
  if (typeof data?.log_tail === "string" && data.log_tail.length) {
    const parts = data.log_tail.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    message = parts[parts.length - 1] || "";
  }

  // 如果后端已生成 zip 绝对路径，前端仍然拼自己的 /download/{job_id}
  const downloadUrl = (status === "succeeded") ? downloadZipUrl(jobId) : null;

  return { ...data, status, message, downloadUrl };
}

/**
 * GET /download/{job_id} -> Blob
 */
export async function downloadResultZip(jobId) {
  if (!jobId) throw new Error("downloadResultZip: 缺少 jobId。");
  const url = `${BRIDGE_API.baseUrl}${BRIDGE_API.paths.download}/${encodeURIComponent(jobId)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);

  const blob = await res.blob();
  const cd = res.headers.get("Content-Disposition") || "";
  const m = cd.match(/filename="?([^"]+)"?/i);
  const filename = m?.[1] || `foam-agent-${jobId}.zip`;
  return { blob, filename };
}

/** 仅拼出下载链接（供前端展示为 <a href>） */
export function downloadZipUrl(jobId) {
  if (!jobId) throw new Error("downloadZipUrl: 缺少 jobId。");
  return `${BRIDGE_API.baseUrl}${BRIDGE_API.paths.download}/${encodeURIComponent(jobId)}`;
}

/* -------------------- DeepSeek 翻译（中文 -> 英文） -------------------- */

/**
 * 把中文需求翻译为英文（用于写入 user_requirement.txt）
 * @param {string} zhText 中文文本
 * @param {string} modelId 例如 "deepseek-v1" | "deepseek-r1"
 * @returns {Promise<string>}
 */
export async function translateToEnglish(zhText, modelId = "deepseek-v1", options = {}) {
  if (!zhText || !zhText.trim()) return "";
  const messages = [
    {
      role: "system",
      content:
        "You are a professional technical translator. Translate the user input into concise, clear English for CFD simulation requirements. Preserve numbers, units, symbols, file/solver names. Output English only."
    },
    { role: "user", content: zhText }
  ];
  const { content } = await createChatCompletion(modelId, messages, options);
  return content || "";
}

/* -------------------- “中文直提交”封装（供 ChatInput 使用） -------------------- */

/**
 * 前端给中文 → DeepSeek 翻译 → POST /run
 * @returns {Promise<{ok:boolean, job_id:string|null, english:string, message?:string|null, zip_url?:string|null}>}
 */
export async function runJobChinese(zhText, options = {}) {
  const { modelId = "deepseek-v1", signal, caseName } = options;
  const english = await translateToEnglish(zhText, modelId, { signal });

  const res = await runFoamAgent({ prompt: english, case_name: caseName });
  // bridge.py 返回 { job_id }
  const jobId = res?.job_id || res?.jobId || res?.id || null;

  return {
    ok: !!jobId, // 以是否拿到 job_id 判定成功
    job_id: jobId,
    english,
    message: res?.message || null,
    zip_url: jobId ? downloadZipUrl(jobId) : null
  };
}

/** pollJob：薄封装 */
export async function pollJob(jobId, options = {}) {
  return getJobStatus(jobId, options);
}

/* -------------------- 直连 DeepSeek（仅用于翻译） -------------------- */

function normalizeUrl(baseUrl, path) {
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const trimmedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${trimmedPath}`;
}

function buildHeaders(requestConfig) {
  // 从 window 或 localStorage 取 DeepSeek 密钥（避免写死在前端）
  const runtimeKey =
    (typeof window !== "undefined" &&
      (window.DEEPSEEK_API_KEY || localStorage.getItem("deepseek_api_key"))) ||
    "";
  const apiKey = requestConfig.apiKey || runtimeKey;
  if (!apiKey) {
    throw new Error(
      "缺少 DeepSeek API Key。请在控制台设置 window.DEEPSEEK_API_KEY='sk-***' 或 localStorage.setItem('deepseek_api_key','sk-***')"
    );
  }
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(requestConfig.headers ?? {})
  };
}

function sanitizeParams(params = {}) {
  const result = {};
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) result[k] = v;
  });
  return result;
}

/**
 * 仅用于 DeepSeek 翻译调用
 * @returns {Promise<{content:string, reasoning:string}>}
 */
export async function createChatCompletion(modelId, messages, options = {}) {
  const preset = getModelConfig(modelId);
  if (!preset) {
    throw new Error(`未找到模型 ${modelId} 的配置，请检查 js/config/modelPresets.js。`);
  }
  const cfg = preset.request;
  if (!cfg?.baseUrl || !cfg?.path || !cfg?.model) {
    throw new Error(`${preset.label} 缺少 baseUrl/path/model 配置。`);
  }

  const url = normalizeUrl(cfg.baseUrl, cfg.path);
  const payload = {
    model: cfg.model,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
    stream: false,
    ...sanitizeParams(cfg.params)
  };
  const headers = buildHeaders(cfg);

  const resp = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: options.signal
  });

  const raw = await resp.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    /* ignore */
  }

  if (!resp.ok) {
    const msg = data?.error?.message || `${resp.status} ${resp.statusText}`;
    throw new Error(msg);
  }

  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const message = choice?.message ?? {};
  const content =
    typeof message?.content === "string"
      ? message.content.trim()
      : data?.output ?? "";
  const reasoning =
    typeof message?.reasoning_content === "string"
      ? message.reasoning_content.trim()
      : data?.reasoning ?? "";

  return { content, reasoning };
}
