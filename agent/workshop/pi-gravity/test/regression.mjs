import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PI_NM, piEntries } from "./pi-runtime.mjs";

const require = createRequire(import.meta.url);
const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { createJiti } = require(path.join(PI_NM, "jiti"));
const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	moduleCache: false,
	alias: Object.fromEntries(piEntries.map(([name, entry]) => [name, `${entry}.js`])),
});

const indexMod = await jiti.import(path.join(EXT_DIR, "index.ts"));
const toolUi = await jiti.import(path.join(EXT_DIR, "tool-ui.ts"));
const { buildNextSyncState, buildPromptPlan, collectBranchAgyActions } = await jiti.import(path.join(EXT_DIR, "context-sync.ts"));

const themeStub = {
	fg: (_token, text) => text,
	bg: (_token, text) => text,
	bold: (text) => text,
};
const renderOpts = (expanded) => ({
	expanded,
	keyHint: (_id, desc) => `ctrl+o ${desc}`,
});

// =========================================================================
// TEST 1: Tool UI metadata capping, read_file preview gating, manage_task
// =========================================================================
{
	const tools = [];
	const startMap = new Map();
	const cwd = "C:\\repo";

	// 1a. 10 KB command clipped to 200 chars, no title stored when target exists
	const hugeCmd = 'powershell -Command "' + "Write-Host hello; ".repeat(600) + '"';
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "cmd1",
			name: "run_command",
			kind: "execute",
			title: hugeCmd,
			status: "in_progress",
			rawInput: { CommandLine: hugeCmd },
		},
		cwd,
		startMap,
	);
	assert.equal(tools.length, 1);
	assert.equal(tools[0].target.length, 200);
	assert.ok(tools[0].target.endsWith("…"));
	assert.equal(tools[0].title, undefined);

	// 1b. Completion update with generic title must NOT overwrite target or re-add title
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "cmd1",
			title: "Command finished",
			status: "completed",
			rawOutput: { exit_code: 0, output: "Created At: now\nCommand output:\nOK done" },
		},
		cwd,
		startMap,
	);
	assert.equal(tools[0].target.length, 200);
	assert.equal(tools[0].title, undefined);
	assert.equal(tools[0].outputPreview, "OK done");

	// 1c. Successful read_file skips outputPreview; failed read_file preserves it
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "read-ok",
			name: "read_file",
			kind: "read",
			title: "File C:\\repo\\src\\app.ts",
			status: "completed",
			rawInput: { Path: "C:\\repo\\src\\app.ts", StartLine: 1, EndLine: 44 },
			rawOutput: { output: "Showing lines 1-44 of 44\n1: export const x = 1;" },
		},
		cwd,
		startMap,
	);
	assert.equal(tools.find((t) => t.id === "read-ok").outputPreview, undefined);

	// Provisional read_file diagnostic survives subsequent failed update without output
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "read-stream-fail",
			name: "read_file",
			kind: "read",
			status: "in_progress",
			rawInput: { Path: "C:\\repo\\secret.ts" },
			rawOutput: { output: "EACCES: permission denied" },
		},
		cwd,
		startMap,
	);
	toolUi.upsertAcpToolRecord(tools, { toolCallId: "read-stream-fail", status: "failed" }, cwd, startMap);
	assert.equal(tools.find((t) => t.id === "read-stream-fail").outputPreview, "EACCES: permission denied");

	// Provisional read_file body is stripped once completed succeeds
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "read-stream-ok",
			name: "read_file",
			kind: "read",
			status: "in_progress",
			rawInput: { Path: "C:\\repo\\ok.ts" },
			rawOutput: { output: "1: const a = 1;" },
		},
		cwd,
		startMap,
	);
	toolUi.upsertAcpToolRecord(tools, { toolCallId: "read-stream-ok", status: "completed" }, cwd, startMap);
	assert.equal(tools.find((t) => t.id === "read-stream-ok").outputPreview, undefined);

	// Fallback title from rawName is also capped at 200 chars
	const longName = "custom_tool_" + "z".repeat(250);
	toolUi.upsertAcpToolRecord(tools, { toolCallId: "long-name", name: longName, status: "completed" }, cwd, startMap);
	const longNameRec = tools.find((t) => t.id === "long-name");
	assert.equal(longNameRec.title.length, 200);
	assert.ok(longNameRec.title.endsWith("…"));

	// 1d. manage_task formatting & legacy title-only compatibility
	toolUi.upsertAcpToolRecord(
		tools,
		{
			toolCallId: "mt1",
			name: "manage_task",
			kind: "other",
			title: "Run manage_task",
			status: "completed",
			rawInput: { Action: "status", TaskId: "task-42" },
		},
		cwd,
		startMap,
	);
	toolUi.upsertAcpToolRecord(
		tools,
		{ toolCallId: "mt2", name: "manage_task", kind: "other", title: "Run manage_task", status: "completed" },
		cwd,
		startMap,
	);
	const legacy = [{ id: "old", title: "legacy-title", kind: "execute", status: "completed" }];
	const box = toolUi.renderAgyActionsEntry({ assistantTimestamp: 1, tools: [...tools, ...legacy] }, renderOpts(true), themeStub);
	const rendered = box.render(140).join("\n");
	assert.ok(rendered.includes("task   status task-42"));
	assert.ok(rendered.includes("task   manage_task"));
	assert.ok(rendered.includes("legacy-title"));
	assert.ok(!rendered.includes("Showing lines 1-44"));
	assert.ok(rendered.includes("EACCES: permission denied"));

	const widget = toolUi.createLiveToolWidget({ requestRender() {} }, themeStub, {
		startedAt: Date.now(), tools: [], plan: [{ content: "Inspect", status: "in_progress" }],
	});
	try {
		assert.match(widget.render(100).join("\n"), /⠋ agy · working/);
	} finally {
		widget.dispose();
	}

	console.log("TEST_1_TOOL_UI_OK");
}

// =========================================================================
// Fake ACP process helper
// =========================================================================
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-gravity-test-"));
const spawnCountFile = path.join(tmpDir, "spawns.log");
const fakeAgyScript = path.join(tmpDir, "acp");
const fakeUsageScript = path.join(tmpDir, "usage");

fs.writeFileSync(
	fakeUsageScript,
	`
const mode = process.env.FAKE_USAGE_MODE || "ok";
if (mode === "fail") {
	process.stderr.write("not authenticated\\n");
	process.exit(1);
}
if (mode === "error_status") {
	process.stdout.write(JSON.stringify({ status: "ERROR", error: "quota service unavailable" }));
	process.exit(0);
}
process.stdout.write(JSON.stringify({
	conversation_id: "",
	status: "SUCCESS",
	response: "Gemini Models\\tWeekly Limit Remaining\\t99%\\t2026-12-13T05:39:40Z\\n",
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9853, reset_time: "2099-12-13T05:39:40Z" },
						{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9613, reset_time: "2099-12-06T10:39:40Z" },
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
						{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
					],
				},
			],
		},
	},
}));
`,
);

fs.writeFileSync(
	fakeAgyScript,
	`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const countFile = process.env.FAKE_AGY_LOG;
const mode = process.env.FAKE_AGY_MODE || "catalog";
const skillsTest = mode === "skills" || mode === "legacy_skills";
const compactTest = mode.startsWith("compact_");
const restoreErrors = mode === "restore" ? JSON.parse(process.env.FAKE_AGY_RESTORE_ERRORS) : null;
fs.appendFileSync(countFile, "spawn:" + mode + ":" + process.argv.slice(2).join(" ") + "\\n");

const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

let mcpServerUrl = null;
let mcpAuth = null;
let sessionSeq = 0;
let staleTriggered = false;
let setupHeld = false;
let pausedPromptId;

async function callMcpTool(name, args) {
	const initRes = await fetch(mcpServerUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: mcpAuth },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
	});
	const init = await initRes.json();
	fs.appendFileSync(countFile, "serverVersion:" + init.result.serverInfo.version + "\\n");
	const callRes = await fetch(mcpServerUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: mcpAuth },
		body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
	});
	return callRes.json();
}

rl.on("line", async (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (skillsTest && msg.method.startsWith("session/")) {
		fs.appendFileSync(countFile, msg.method + " " + JSON.stringify(msg.params) + "\\n");
	}
	if (mode === "hold:" + msg.method && !setupHeld) {
		setupHeld = true;
		if (msg.method === "initialize") {
			fs.writeFileSync(path.join(process.cwd(), "held-startup.pid"), String(process.pid));
			// Bound the fixture's lifetime even if a regressed client never kills it.
			setTimeout(() => process.exit(1), 10_000).unref();
		}
		fs.appendFileSync(countFile, mode + "\\n");
		return;
	}
	if (mode.startsWith("hold:") && msg.method === "session/prompt") {
		fs.appendFileSync(countFile, "prompt:" + mode + "\\n");
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		return;
	}
	if (msg.method === "initialize") {
		fs.appendFileSync(countFile, "clientVersion:" + (msg.params?.clientInfo?.version ?? "") + "\\n");
		const agentCapabilities = restoreErrors || skillsTest ? { sessionCapabilities: { resume: true }, loadSession: true } : {};
		if (mode === "skills") agentCapabilities._meta = { antigravity: { systemPrompt: { append: true } } };
		send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities } });
	} else if (msg.method === "session/resume" || msg.method === "session/load") {
		fs.appendFileSync(countFile, msg.method + ":" + mode + "\\n");
		const code = restoreErrors?.[msg.method];
		if (code) send({ jsonrpc: "2.0", id: msg.id, error: { code, message: "restore failed" } });
		else send({ jsonrpc: "2.0", id: msg.id, result: {} });
	} else if (msg.method === "session/prompt" && mode === "restore") {
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
	} else if (msg.method === "session/new") {
		fs.appendFileSync(countFile, "session/new:" + mode + "\\n");
		const srv = msg.params?.mcpServers?.[0];
		if (srv) {
			mcpServerUrl = srv.url;
			const h = (srv.headers || []).find((x) => x.name === "Authorization");
			mcpAuth = h?.value;
		}
		if (mode === "hang") return;
		if (mode === "malformed_json") return process.stdout.write("not JSON: private data\\n");
		if (mode === "null_response") return send(null);
		if (mode === "empty_catalog") {
			send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-empty", configOptions: [] } });
			return;
		}
		if (mode === "bad_catalog") {
			send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-bad", configOptions: "not-an-array" } });
			return;
		}
		if (mode === "missing_value") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: "sess-group",
					configOptions: [{ id: "model", options: [{ name: "Group", options: [{ value: "x", name: "X" }] }] }],
				},
			});
			return;
		}
		if (mode === "bad_available") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: "sess-bad-avail",
					configOptions: [{ id: "model", options: [{ value: "gemini-5-test", name: "Gemini 5 Test" }] }],
					models: { availableModels: {} },
				},
			});
			return;
		}
		if (mode === "catalog") {
			await new Promise((r) => setTimeout(r, 80));
		}
		sessionSeq += 1;
		const newSessionId = "sess-" + sessionSeq;
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				sessionId: newSessionId,
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon",
						options: [
							{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
							{ value: "gemini-5-test", name: "Gemini 5 Test" },
						],
					},
					{
						id: "thought_level",
						currentValue: "high",
						options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
					},
				],
				models: {
					availableModels: [
						{ modelId: "gemini-4-neon-low", name: "low" },
						{ modelId: "gemini-4-neon-high", name: "high" },
						{ modelId: "gemini-5-test-high", name: "high" },
					],
				},
			},
		});
	} else if (msg.method === "session/close") {
		fs.appendFileSync(countFile, "session/close:" + mode + "\\n");
		send({ jsonrpc: "2.0", id: msg.id, result: {} });
	} else if (msg.method === "session/set_config_option") {
		if ((mode === "stale_32002" || mode === "skills") && msg.params?.sessionId === "sess-1" && !staleTriggered) {
			staleTriggered = true;
			send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found: sess-1" } });
			return;
		}
		send({ jsonrpc: "2.0", id: msg.id, result: {} });
	} else if (msg.method === "session/prompt" && (mode === "stale_32002" || skillsTest)) {
		const sid = msg.params.sessionId;
		if (skillsTest) {
			send({
				jsonrpc: "2.0", method: "session/update",
				params: { sessionId: sid, update: { sessionUpdate: "config_option_update", configOptions: [] } },
			});
		}
		const promptText = (msg.params.prompt || []).map((b) => b.text || "").join("\\n");
		fs.appendFileSync(countFile, "prompt:" + sid + ":" + (promptText.includes("<pi_conversation_history>") ? "handoff" : "direct") + "\\n");
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply from " + sid } } },
		});
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } } });
	} else if (msg.method === "session/prompt" && (mode === "summary_32002" || compactTest)) {
		const sid = msg.params.sessionId;
		if (compactTest && sid === "sess-1") {
			const reply = await callMcpTool("link_send", { text: "ping" });
			fs.appendFileSync(countFile, mode + (reply.error ? ":rejected" : ":resolved") + "\\n");
			if (reply.error) {
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
				return;
			}
		}
		const promptText = (msg.params.prompt || []).map((b) => b.text || "").join("\\n");
		if (sid === "sess-2" && (mode === "summary_32002" || mode === "compact_failed")) {
			send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found: sess-2" } });
			return;
		}
		fs.appendFileSync(countFile, "summary_prompt:" + sid + ":" + (promptText.includes("<pi_conversation_history>") ? "handoff" : "direct") + "\\n");
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Chat on " + sid } } },
		});
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } } });
	} else if (msg.method === "session/prompt" && (mode === "cancelled_usage" || mode === "usage_write_failure" || mode === "abort_exit")) {
		const sid = msg.params.sessionId;
		send({
			jsonrpc: "2.0", method: "session/update",
			params: { sessionId: sid, update: {
				sessionUpdate: "tool_call", toolCallId: "saved", name: "write_file", status: "completed",
				rawInput: { Path: path.join(process.cwd(), "src", "saved.ts") },
			} },
		});
		if (mode === "abort_exit") {
			fs.appendFileSync(countFile, "abort_exit:ready\\n");
			return;
		}
		if (mode === "cancelled_usage") {
			send({
				jsonrpc: "2.0", method: "session/update",
				params: { sessionId: sid, update: {
					sessionUpdate: "tool_call", toolCallId: "pending", name: "write_file", status: "in_progress",
					rawInput: { Path: path.join(process.cwd(), "src", "pending.ts") },
				} },
			});
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 100, size: 1048576 } },
		});
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: { stopReason: mode === "cancelled_usage" ? "cancelled" : "end_turn", usage: { inputTokens: 1000, outputTokens: 20 } },
		});
	} else if (msg.method === "session/cancel") {
		if (mode === "abort_exit") process.exit(1);
		fs.appendFileSync(countFile, "session/cancel:" + mode + ":" + msg.params.sessionId + "\\n");
	} else if (msg.method === "session/prompt" && mode === "cumulative_usage") {
		const sid = msg.params.sessionId;
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 154556, size: 1048576 } },
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Analyzed" } } },
		});
		send({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				stopReason: "end_turn",
				usage: {
					inputTokens: 169175,
					outputTokens: 40000,
					thoughtTokens: 13990,
					cachedReadTokens: 3401021,
					cachedWriteTokens: 0,
				},
			},
		});
	} else if (msg.method === "session/prompt" && (mode === "overflow_actions" || mode === "overflow_success")) {
		let id = 0;
		function action(name, file, status = "completed") {
			send({
				jsonrpc: "2.0", method: "session/update",
				params: { sessionId: msg.params.sessionId, update: {
					sessionUpdate: "tool_call", toolCallId: String(++id), name, status,
					rawInput: { Path: path.join(process.cwd(), file) },
				} },
			});
		}
		for (let i = 0; i <= 50; i++) action("write_file", "write-" + i);
		if (mode === "overflow_success") return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		action("read_file", "write-0"); // Same path, different operation.
		action("edit_file", "after cap  v2.ts");
		action("write_file", "write-0"); // Already on a card.
		action("write_file", "write-50"); // Already in overflow.
		action("read_file", "failed", "failed");
		action("write_file", "unfinished", "in_progress");
		action("run_command", "not-a-file-op");
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
	} else if (msg.method === "session/prompt" && mode === "action_persistence") {
		const sid = msg.params.sessionId;
		// Partial ACP updates: path arrives before kind/name, completion arrives without repeating path
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "partial1",
					locations: [{ path: path.join(process.cwd(), "src", "notes.ts") }],
					status: "in_progress",
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "partial1",
					kind: "read",
					status: "completed",
				},
			},
		});
		// Failed read_file with huge synthetic path must not persist filePath into pi-gravity-actions
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "bigfail1",
					name: "read_file",
					kind: "read",
					status: "failed",
					rawInput: { Path: path.join(process.cwd(), "a".repeat(65_536)) },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checked" } } },
		});
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5 } } });
	} else if (msg.method === "session/prompt") {
		const sid = msg.params.sessionId;
		if (mode === "mcp_turn" && sid === "sess-1") {
			pausedPromptId = msg.id;
			await callMcpTool("link_send", { text: "abandoned" });
			return;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: { sessionUpdate: "tool_call", toolCallId: "step1", name: "update_steps", title: "Run update_steps", status: "in_progress" },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "step1", status: "completed" } },
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "read1",
					name: "read_file",
					kind: "read",
					status: "completed",
					rawInput: { Path: path.join(process.cwd(), "pre.ts") },
					rawOutput: { output: "1: secret file body" },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "span1",
					name: "run_command",
					kind: "execute",
					status: "in_progress",
					rawInput: { CommandLine: "long-running-cmd" },
				},
			},
		});
		if (mode === "mcp_cancel_usage" || mode === "mcp_cancel_zero_used") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: { sessionUpdate: "usage_update", used: mode === "mcp_cancel_zero_used" ? 0 : 100, size: 1048576 },
				},
			});
		}
		// agy 1.5.26 repeats the lazy MCP wrapper's name and server input on both notifications.
		function lazyMcpUpdate(server, tool, status) {
			const input = { Arguments: { text: "ping" }, ServerName: server, ToolName: tool };
			const completed = status === "completed";
			send({
				jsonrpc: "2.0", method: "session/update",
				params: { sessionId: sid, update: {
					sessionUpdate: completed ? "tool_call_update" : "tool_call", toolCallId: "lazy-" + server,
					name: "call_mcp_tool", args: input, rawInput: input, status, kind: "execute", title: "MCP Tool " + tool,
					...(completed ? { rawOutput: "ok", content: [{ type: "content", content: { type: "text", text: "ok" } }] } : {}),
				} },
			});
		}
		if (mode === "mcp_turn") {
			// Settle the abandoned prompt only after the replacement has mounted its widget.
			send({ jsonrpc: "2.0", id: pausedPromptId, result: { stopReason: "cancelled", usage: { inputTokens: 1 } } });
			// Even an eager-looking tool name on a different server is an internal agy action.
			lazyMcpUpdate("other", "mcp_pi_ping", "in_progress");
			lazyMcpUpdate("other", "mcp_pi_ping", "completed");
			lazyMcpUpdate("pi", "link_send", "in_progress");
			for (const action of [
				{ toolCallId: "file", name: "write_file", title: "File src/mcp_pi_ping.ts", rawInput: { Path: "src/mcp_pi_ping.ts" } },
				{ toolCallId: "eager", name: "mcp_pi_ping" },
				{ toolCallId: "title-only", title: "Run mcp_pi_ping" },
			]) {
				send({
					jsonrpc: "2.0", method: "session/update",
					params: { sessionId: sid, update: { sessionUpdate: "tool_call", status: "completed", ...action } },
				});
			}
		}
		await new Promise((r) => setTimeout(r, 25));

		let mcpRes;
		try {
			mcpRes = await callMcpTool("link_send", { text: "ping" });
		} catch {
			send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
			return;
		}
		if (mcpRes?.error) {
			// A spanning action finishes while the Pi stream is paused, before ACP confirms cancellation.
			if (mode === "mcp_cancel_usage") {
				send({
					jsonrpc: "2.0", method: "session/update",
					params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "span1", status: "completed" } },
				});
			}
			const cancelledResult =
				mode === "mcp_cancel_usage"
					? { stopReason: "cancelled", usage: { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 300, cachedWriteTokens: 0 } }
					: mode === "mcp_cancel_zero_used"
						? { stopReason: "cancelled", usage: { inputTokens: 300_000, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } }
						: { stopReason: "cancelled" };
			send({ jsonrpc: "2.0", id: msg.id, result: cancelledResult });
			return;
		}
		if (mode === "mcp_turn") lazyMcpUpdate("pi", "link_send", "completed");

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "span1",
					title: "Command finished",
					status: "completed",
					rawOutput: { exit_code: 0, output: "done" },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "edit1",
					name: "edit_file",
					kind: "edit",
					status: "completed",
					rawInput: { Path: path.join(process.cwd(), "post.ts") },
				},
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } },
		});
		send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
	}
});
`,
);

const prevCwd = process.cwd();
process.chdir(tmpDir);
process.env.AGY_BIN = process.execPath;
process.env.FAKE_AGY_LOG = spawnCountFile;

function createMockPi(opts = {}) {
	let providerConfig = null;
	const handlers = new Map();
	const commands = new Map();
	const events = [];
	const pi = {
		registerEntryRenderer() {},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		registerProvider(name, config) {
			providerConfig = { name, config };
		},
		on(event, fn) {
			handlers.set(event, fn);
		},
		appendEntry(customType, data) {
			events.push({ kind: "appendEntry", customType, data, at: Date.now() });
		},
		appendUsage(record) {
			events.push({ kind: "appendUsage", record, at: Date.now() });
			if (opts.throwOnAppendUsage) throw new Error("usage write failed");
		},
	};
	return { pi, getProvider: () => providerConfig, handlers, commands, events };
}

function readLogLines() {
	if (!fs.existsSync(spawnCountFile)) return [];
	return fs.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
}

async function waitForLog(entry, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (readLogLines().includes(entry)) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error(`Timed out waiting for log entry: ${entry}`);
}

try {
	const piAiDist = path.join(PI_NM, "@earendil-works", "pi-ai", "dist");
	const agentDist = path.join(PI_NM, "@earendil-works", "pi-coding-agent", "dist");
	const piAi = await import(pathToFileURL(path.join(piAiDist, "index.js")));
	const piAiProviders = await import(pathToFileURL(path.join(piAiDist, "providers", "all.js")));
	const composer = await import(pathToFileURL(path.join(agentDist, "core", "provider-composer.js")));
	const compactionMod = await import(pathToFileURL(path.join(agentDist, "core", "compaction", "compaction.js")));
	const emptyModelConfig = { getProvider: () => undefined };
	const pkgVersion = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "package.json"), "utf8")).version;

	// =========================================================================
	// TEST 2: Catalog refresh, generation replacement, malformed rejection, API isolation
	// =========================================================================
	{
		const { pi, getProvider, handlers } = createMockPi();
		indexMod.default(pi);
		const { config } = getProvider();
		assert.equal(config.api, "pi-gravity-acp");

		// Default catalog inherits reference pricing & windows from Pi's installed built-in catalogs
		const refNeon = piAiProviders.getBuiltinModels("google").find((m) => m.id === "gemini-4-neon");
		const refClaude = piAiProviders.getBuiltinModels("anthropic").find((m) => m.id === "claude-sonnet-5-5");
		assert.ok(refNeon && refClaude);
		const neonDefault = config.models.find((m) => m.id === "gemini-4-neon");
		const claudeDefault = config.models.find((m) => m.id === "claude-sonnet-5-5");
		const orchDefault = config.models.find((m) => m.id === "gemini-pro-orchestrator-neon");
		assert.deepEqual(neonDefault.cost, refNeon.cost);
		assert.equal(neonDefault.contextWindow, refNeon.contextWindow);
		assert.deepEqual(claudeDefault.cost, refClaude.cost);
		assert.equal(claudeDefault.contextWindow, refClaude.contextWindow);
		assert.equal(claudeDefault.maxTokens, refClaude.maxTokens);
		assert.deepEqual(orchDefault.cost, refNeon.cost);

		// Cached zero-cost / legacy-window models in models-store.json are hydrated immediately
		const hydratedStored = indexMod.fromStoredModels({
			checkedAt: Date.now(),
			models: [
				{
					type: "chat",
					id: "claude-sonnet-5-5",
					name: "Claude Sonnet 5.5",
					api: "pi-gravity-acp",
					provider: "agy",
					baseUrl: "acp://pi-gravity",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 64_000,
				},
			],
		});
		assert.equal(hydratedStored.length, 1);
		assert.deepEqual(hydratedStored[0].cost, refClaude.cost);
		assert.equal(hydratedStored[0].contextWindow, refClaude.contextWindow);
		assert.equal(hydratedStored[0].maxTokens, refClaude.maxTokens);

		// Runtime modelRegistry entries override static builtins when provided
		const overriddenStored = indexMod.fromStoredModels(
			{ checkedAt: Date.now(), models: hydratedStored },
			[{ ...refClaude, cost: { input: 9, output: 45, cacheRead: 0.9, cacheWrite: 11 } }],
		);
		assert.equal(overriddenStored[0].cost.input, 9);

		// Without stored cache and without network, refreshModels still applies active modelRegistry overrides
		const mockOfflineReg = createMockPi();
		indexMod.default(mockOfflineReg.pi);
		const cfgOfflineReg = mockOfflineReg.getProvider().config;
		await mockOfflineReg.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			modelRegistry: {
				getAll: () => [{ ...refNeon, cost: { input: 99, output: 199, cacheRead: 9.9, cacheWrite: 0 } }],
			},
			sessionManager: { getSessionId: () => "pi-sess-offline-reg", getBranch: () => [], getEntries: () => [] },
		});
		const offlineModels = await cfgOfflineReg.refreshModels({
			allowNetwork: false,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		assert.equal(offlineModels.find((m) => m.id === "gemini-4-neon")?.cost.input, 99);
		await mockOfflineReg.handlers.get("session_shutdown")();

		// Foreign API entries cached under the same "agy" provider key must be ignored
		const foreign = indexMod.fromStoredModels({
			checkedAt: Date.now(),
			models: [
				{
					type: "chat",
					id: "gemini-foreign",
					name: "Foreign",
					api: "agy-acp",
					provider: "agy",
					baseUrl: "acp://agy",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_048_576,
					maxTokens: 65_536,
				},
			],
		});
		assert.equal(foreign.length, 0, "Stored models from a foreign API must be ignored");

		// Stuck ACP refresh aborted via Pi Models.refresh kills ephemeral process and next force succeeds
		const store1 = new piAi.InMemoryModelsStore();
		const models1 = piAi.createModels({ modelsStore: store1 });
		models1.setProvider(composer.composeModelProvider("agy", undefined, emptyModelConfig, config));

		process.env.FAKE_AGY_MODE = "hang";
		const hangCtrl = new AbortController();
		const hangPromise = models1.refresh({ allowNetwork: true, providers: ["agy"], signal: hangCtrl.signal });
		await waitForLog("session/new:hang");
		hangCtrl.abort();
		const hangRes = await hangPromise;
		assert.equal(hangRes.aborted, true);
		assert.equal(hangRes.errors.size, 0);

		process.env.FAKE_AGY_MODE = "catalog";
		const afterHangRes = await models1.refresh({ allowNetwork: true, force: true, providers: ["agy"] });
		assert.equal(afterHangRes.errors.size, 0);
		assert.ok(models1.getModel("agy", "gemini-5-test"));
		assert.ok(readLogLines().includes(`clientVersion:${pkgVersion}`), "ACP clientInfo.version must match package.json");

		// Aborted refresh must never pollute subsequent offline fallback
		const mockAbort = createMockPi();
		indexMod.default(mockAbort.pi);
		const cfgAbort = mockAbort.getProvider().config;
		const abortCtrl = new AbortController();
		const abortRefresh = cfgAbort.refreshModels({ allowNetwork: true, signal: abortCtrl.signal, publish: async () => true });
		abortCtrl.abort();
		await assert.rejects(abortRefresh, { message: "agy acp client closed" });
		const offlineAfterAbort = await cfgAbort.refreshModels({
			allowNetwork: false,
			stored: undefined,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		assert.ok(!offlineAfterAbort.some((m) => m.id === "gemini-5-test"));
		assert.ok(offlineAfterAbort.some((m) => m.id === "gemini-4-neon"));

		// Empty, malformed, missing-value, or invalid-availableModels catalog must reject & preserve prior cache
		const store = new piAi.InMemoryModelsStore();
		const models = piAi.createModels({ modelsStore: store });
		const mock5 = createMockPi();
		indexMod.default(mock5.pi);
		models.setProvider(composer.composeModelProvider("agy", undefined, emptyModelConfig, mock5.getProvider().config));

		process.env.FAKE_AGY_MODE = "catalog";
		const okRes = await models.refresh({ allowNetwork: true, providers: ["agy"] });
		assert.equal(okRes.errors.size, 0);
		const beforeBad = await store.read("agy");
		assert.ok(beforeBad.models.some((m) => m.id === "gemini-5-test"));

		for (const badMode of ["empty_catalog", "bad_catalog", "missing_value", "bad_available"]) {
			process.env.FAKE_AGY_MODE = badMode;
			const errRes = await models.refresh({ allowNetwork: true, force: true, providers: ["agy"] });
			assert.equal(errRes.errors.size, 1, `bad mode ${badMode} must report refresh error`);
			const afterBad = await store.read("agy");
			assert.equal(afterBad.checkedAt, beforeBad.checkedAt, `checkedAt must not be renewed on ${badMode}`);
			assert.equal(models.getModel("agy", "gemini-5-test")?.reasoning, true, `reasoning must be preserved on ${badMode}`);
			assert.equal(models.getModel("agy", "undefined"), undefined, `must never register 'undefined' model on ${badMode}`);
		}

		// session_shutdown mid-refresh must never persist afterwards
		const mockShut = createMockPi();
		indexMod.default(mockShut.pi);
		const cfgShut = mockShut.getProvider().config;
		let persistedAfterShutdown = false;
		process.env.FAKE_AGY_MODE = "catalog";
		const shutPromise = cfgShut.refreshModels({
			allowNetwork: true,
			force: true,
			signal: new AbortController().signal,
			publish: async () => {
				persistedAfterShutdown = true;
				return true;
			},
		});
		await mockShut.handlers.get("session_shutdown")();
		await assert.rejects(shutPromise, { message: "agy acp client closed" });
		assert.equal(persistedAfterShutdown, false);

		// Overlapping refreshes replace generation cleanly with 0 errors
		process.env.FAKE_AGY_MODE = "catalog";
		const p1 = models.refresh({ allowNetwork: true, force: true, providers: ["agy"] });
		await new Promise((r) => setTimeout(r, 20));
		const p2 = models.refresh({ allowNetwork: true, force: true, providers: ["agy"] });
		const [mRes1, mRes2] = await Promise.all([p1, p2]);
		assert.equal(mRes1.errors.size, 0);
		assert.equal(mRes2.errors.size, 0);
		assert.ok(models.getModel("agy", "gemini-5-test"));

		await handlers.get("session_shutdown")();
		await mockAbort.handlers.get("session_shutdown")();
		await mock5.handlers.get("session_shutdown")();
		console.log("TEST_2_CATALOG_REFRESH_OK");
	}

	// =========================================================================
	// TEST 3: MCP pause partitions finished vs spanning tools & remounts widget immediately
	// =========================================================================
	{
		process.env.FAKE_AGY_MODE = "mcp_turn";
		const mock3 = createMockPi();
		indexMod.default(mock3.pi);
		const cfg3 = mock3.getProvider().config;
		const widgetEvents = [];
		const liveRows = [];
		await mock3.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: true,
			ui: {
				setWidget(key, factory) {
					assert.equal(key, "pi-gravity-live");
					widgetEvents.push({ key, mounted: typeof factory === "function" });
					if (typeof factory === "function") {
						const capture = () => liveRows.push(...widget.render(120));
						const widget = factory({ requestRender: capture }, themeStub);
						capture();
					}
				},
			},
			sessionManager: { getSessionId: () => "pi-sess-3", getBranch: () => [], getEntries: () => [] },
		});

		const model = cfg3.models[0];
		const sysMsg = {
			role: "system",
			content: "You are a helpful assistant.",
			toolsAdded: [
				{
					name: "link_send",
					description: "Send link",
					parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
				},
			],
			timestamp: Date.now(),
		};
		const userMsg = { role: "user", content: "Run test", timestamp: Date.now() };

		// Diverge instead of returning the first MCP result. Its late cancellation must not clear the new widget.
		const paused = await cfg3.streamSimple(model, { messages: [sysMsg, userMsg] }).result();
		assert.equal(paused.stopReason, "toolUse", paused.errorMessage);
		const widgetStart = widgetEvents.length;
		const stream1 = cfg3.streamSimple(model, { messages: [sysMsg, userMsg] });
		let msg1 = null;
		for await (const ev of stream1) {
			if (ev.type === "error") throw new Error("stream1 error: " + ev.error?.errorMessage);
			if (ev.type === "done") msg1 = ev.message;
		}
		assert.equal(msg1.stopReason, "toolUse");
		const beforePause = widgetEvents.slice(widgetStart).map((e) => e.mounted);
		assert.ok(readLogLines().includes(`serverVersion:${pkgVersion}`), "MCP serverInfo.version must match package.json");
		const card1Entries = mock3.events.filter((e) => e.customType === "pi-gravity-actions");
		assert.equal(card1Entries.length, 1);
		assert.deepEqual(card1Entries[0].data.tools.map((t) => t.id), ["read1", "lazy-other", "file"]);
		assert.equal(card1Entries[0].data.tools[2].filePath, "src/mcp_pi_ping.ts");
		assert.equal(card1Entries[0].data.tools[0].target, "pre.ts");
		assert.equal(card1Entries[0].data.tools[1].title, "MCP Tool mcp_pi_ping");

		await new Promise((r) => setTimeout(r, 150));

		const tr = {
			role: "toolResult",
			toolCallId: msg1.content[0].id,
			toolName: "link_send",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: Date.now(),
		};
		const stream2 = cfg3.streamSimple(model, { messages: [sysMsg, userMsg, msg1, tr] });
		assert.equal(widgetEvents[widgetEvents.length - 1]?.mounted, true);
		let msg2 = null;
		for await (const ev of stream2) {
			if (ev.type === "error") throw new Error("stream2 error: " + ev.error?.errorMessage);
			if (ev.type === "done") msg2 = ev.message;
		}
		assert.equal(msg2.stopReason, "stop");
		const allCards = mock3.events.filter((e) => e.customType === "pi-gravity-actions");
		assert.equal(allCards.length, 2);
		const card2Tools = allCards[1].data.tools;
		assert.deepEqual(card2Tools.map((t) => t.id), ["span1", "edit1"]);
		assert.ok(liveRows.some((line) => line.includes("MCP Tool mcp_pi_ping")));
		assert.ok(!liveRows.some((line) => line.includes("MCP Tool link_send")));
		const spanRec = card2Tools.find((t) => t.id === "span1");
		assert.equal(spanRec.target, "long-running-cmd");
		assert.equal(spanRec.status, "completed");
		assert.ok(spanRec.durationMs >= 140);
		assert.ok(mock3.events.some((e) => e.customType === "pi-gravity-sync"));

		await mock3.handlers.get("session_shutdown")();
		assert.ok(mock3.events.some((e) => e.kind === "appendUsage"), "The abandoned turn must settle");
		assert.deepEqual(beforePause, [true, false], "Only the new turn's own MCP pause should clear its widget");
		console.log("TEST_3_MCP_SPANNING_TOOL_OK");
	}

	// =========================================================================
	// TEST 4: appendEntry throw during MCP flush emits error cleanly (no hang)
	// =========================================================================
	{
		process.env.FAKE_AGY_MODE = "mcp_cancel_zero_used";
		const mock4 = createMockPi();
		let attempts = 0;
		mock4.pi.appendEntry = () => {
			attempts++;
			throw new Error("disk full");
		};
		indexMod.default(mock4.pi);
		const cfg4 = mock4.getProvider().config;
		await mock4.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-4", getBranch: () => [], getEntries: () => [] },
		});

		const model = cfg4.models[0];
		const sysMsg = {
			role: "system",
			content: "You are a helpful assistant.",
			toolsAdded: [
				{
					name: "link_send",
					description: "Send link",
					parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
				},
			],
			timestamp: Date.now(),
		};
		const userMsg = { role: "user", content: "Run test", timestamp: Date.now() };

		const usageRecorded = new Promise((resolve) => { mock4.pi.appendUsage = resolve; });
		let timer;
		try {
			const deadline = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("Stalled after failed MCP action flush")), 2000);
			});
			const stream = cfg4.streamSimple(model, { messages: [sysMsg, userMsg] });
			const events = await Promise.race([Array.fromAsync(stream), deadline]);
			const errEv = events.at(-1);
			assert.equal(errEv.type, "error");
			assert.equal(errEv.reason, "error");
			assert.equal(errEv.error.errorMessage, "disk full");
			// Usage follows the cancellation flush, which must not retry the failed entry.
			await Promise.race([usageRecorded, deadline]);
			assert.equal(attempts, 1);
		} finally {
			clearTimeout(timer);
			await mock4.handlers.get("session_shutdown")();
		}
		console.log("TEST_4_MCP_FLUSH_ERROR_OK");
	}

	// =========================================================================
	// TEST 5: Usage normalization against real Pi overflow & cache-miss checks
	// =========================================================================
	{
		const { isContextOverflow } = await import(
			pathToFileURL(path.join(piAiDist, "utils", "overflow.js"))
		);
		const { detectCacheMiss } = await import(
			pathToFileURL(path.join(agentDist, "core", "cache-stats.js"))
		);

		const splitMulti = indexMod.splitAgyUsage(
			{ inputTokens: 169175, outputTokens: 40000, thoughtTokens: 13990, cachedReadTokens: 3401021, cachedWriteTokens: 0 },
			154556,
		);
		const uMulti = splitMulti.usage;
		assert.equal(uMulti.totalTokens, 154556);
		assert.equal(uMulti.output, 40000);
		assert.equal(uMulti.cacheWrite, 0);
		assert.ok(uMulti.input + uMulti.cacheRead + uMulti.cacheWrite <= 154556);
		assert.ok(splitMulti.extraUsage);
		assert.equal(uMulti.input + splitMulti.extraUsage.input, 169175);
		assert.equal(uMulti.cacheRead + splitMulti.extraUsage.cacheRead, 3401021);
		assert.equal(uMulti.cacheWrite + splitMulti.extraUsage.cacheWrite, 0);
		assert.equal(splitMulti.extraUsage.output, 0);
		assert.equal(
			splitMulti.extraUsage.totalTokens,
			splitMulti.extraUsage.input + splitMulti.extraUsage.cacheRead + splitMulti.extraUsage.cacheWrite,
		);
		const multiMsg = { role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", usage: uMulti, timestamp: 1000 };
		assert.equal(isContextOverflow(multiMsg, 1_048_576), false);
		assert.equal(isContextOverflow(multiMsg, 200_000), false);

		const fallback = indexMod.splitAgyUsage({ inputTokens: 11655, outputTokens: 150, thoughtTokens: 146 }).usage;
		assert.equal(fallback.output, 150);
		assert.equal(fallback.totalTokens, 11805);

		const splitSingle = indexMod.splitAgyUsage(
			{ inputTokens: 2302, outputTokens: 903, cachedReadTokens: 155229, cachedWriteTokens: 0 },
			158112,
		);
		assert.equal(splitSingle.extraUsage, undefined);

		const uBoundary = indexMod.splitAgyUsage(
			{ inputTokens: 500_000, cachedReadTokens: 500_000, cachedWriteTokens: 500_000, outputTokens: 1000 },
			1_048_576,
		).usage;
		assert.ok(uBoundary.input + uBoundary.cacheRead + uBoundary.cacheWrite <= 1_048_576);
		assert.equal(
			isContextOverflow({ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", usage: uBoundary }, 1_048_576),
			false,
		);

		const uTrueOverflow = indexMod.splitAgyUsage(
			{ inputTokens: 200_000, cachedReadTokens: 2_000_000, cachedWriteTokens: 0, outputTokens: 1000 },
			1_060_000,
		).usage;
		assert.equal(
			isContextOverflow({ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", usage: uTrueOverflow }, 1_048_576),
			true,
		);

		const uSingle = splitSingle.usage;
		assert.equal(uSingle.input, 2302);
		assert.equal(uSingle.cacheRead, 155229);
		assert.equal(uSingle.totalTokens, 158112);

		const nextUsage = indexMod.splitAgyUsage(
			{ inputTokens: 113686, outputTokens: 38398, cachedReadTokens: 1396378, cachedWriteTokens: 0 },
			160000,
		).usage;
		const nextMsg = { role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", usage: nextUsage, timestamp: 2000 };
		const miss = detectCacheMiss([{ type: "message", message: multiMsg }], nextMsg, { getModel: () => undefined });
		assert.ok(!miss || miss.missedTokens < 20_000);

		process.env.FAKE_AGY_MODE = "cumulative_usage";
		const mock5 = createMockPi();
		indexMod.default(mock5.pi);
		const cfg5 = mock5.getProvider().config;
		await mock5.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-5", getBranch: () => [], getEntries: () => [] },
		});
		const model = cfg5.models[0];
		const stream5 = cfg5.streamSimple(model, {
			messages: [{ role: "user", content: "Inspect codebase", timestamp: Date.now() }],
		});
		let doneMsg = null;
		for await (const ev of stream5) {
			if (ev.type === "error") throw new Error("stream5 error: " + ev.error?.errorMessage);
			if (ev.type === "done") doneMsg = ev.message;
		}
		assert.ok(doneMsg);
		assert.equal(doneMsg.usage.totalTokens, 154556);
		assert.equal(doneMsg.usage.output, 40000);
		assert.ok(doneMsg.usage.input + doneMsg.usage.cacheRead <= 154556);
		assert.equal(isContextOverflow(doneMsg, model.contextWindow), false);
		const usageRecords = mock5.events.filter((e) => e.kind === "appendUsage");
		assert.equal(usageRecords.length, 1);
		assert.equal(usageRecords[0].record.kind, "agy_rounds");
		assert.equal(usageRecords[0].record.provider, "agy");
		assert.equal(usageRecords[0].record.model, model.id);
		assert.equal(doneMsg.usage.input + usageRecords[0].record.usage.input, 169175);
		assert.equal(doneMsg.usage.cacheRead + usageRecords[0].record.usage.cacheRead, 3401021);
		assert.equal(usageRecords[0].record.usage.output, 0);
		// Verify API-equivalent cost calculation on both message usage and extraUsage
		const expectedTotalCost =
			(169175 * model.cost.input + 40000 * model.cost.output + 3401021 * model.cost.cacheRead) / 1_000_000;
		const actualTotalCost = doneMsg.usage.cost.total + usageRecords[0].record.usage.cost.total;
		assert.ok(Math.abs(actualTotalCost - expectedTotalCost) < 1e-6, `Expected cost ~${expectedTotalCost}, got ${actualTotalCost}`);

		// Tiered model: multi-round extraUsage must be priced at single-round occupancy tier, not summed multi-round tier
		const tieredModel = {
			...model,
			cost: {
				input: 2,
				output: 12,
				cacheRead: 0.2,
				cacheWrite: 0,
				tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
			},
		};
		const tieredSplit = indexMod.splitAgyUsage(
			{ inputTokens: 100_000, outputTokens: 1_000, thoughtTokens: 800, cachedReadTokens: 900_000, cachedWriteTokens: 0 },
			150_000,
			tieredModel,
		);
		assert.ok(tieredSplit.extraUsage);
		const expectedTieredCost = (100_000 * 2 + 1_000 * 12 + 900_000 * 0.2) / 1_000_000;
		const actualTieredCost = tieredSplit.usage.cost.total + tieredSplit.extraUsage.cost.total;
		assert.ok(Math.abs(actualTieredCost - expectedTieredCost) < 1e-6, `Tiered cost must stay on base tier: ${actualTieredCost} vs ${expectedTieredCost}`);

		// Tier boundary rounding: used = 200_001 with two 300k buckets floors visible sum to 200_000,
		// yet tier selection must use reported contextUsed (200_001 > 200_000) consistently across message, delta, and cancel.
		const boundaryModel = {
			...model,
			cost: {
				input: 1,
				output: 1,
				cacheRead: 1,
				cacheWrite: 0,
				tiers: [{ inputTokensAbove: 200_000, input: 2, output: 2, cacheRead: 2, cacheWrite: 0 }],
			},
		};
		const boundarySplit = indexMod.splitAgyUsage(
			{ inputTokens: 300_000, outputTokens: 0, cachedReadTokens: 300_000, cachedWriteTokens: 0 },
			200_001,
			boundaryModel,
		);
		assert.equal(boundarySplit.usage.input + boundarySplit.usage.cacheRead, 200_000);
		assert.ok(boundarySplit.extraUsage);
		const boundaryTotalCost = boundarySplit.usage.cost.total + boundarySplit.extraUsage.cost.total;
		assert.ok(Math.abs(boundaryTotalCost - 1.2) < 1e-6, `Expected high-tier cost 1.2, got ${boundaryTotalCost}`);

		// Single-round turn without delta where used includes output tokens must stay on billable prompt tier
		const singleRoundSplit = indexMod.splitAgyUsage(
			{ inputTokens: 199_999, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 },
			200_001,
			tieredModel,
		);
		assert.equal(singleRoundSplit.extraUsage, undefined);
		const expectedSingleCost = (199_999 * 2 + 2 * 12) / 1_000_000;
		assert.ok(
			Math.abs(singleRoundSplit.usage.cost.total - expectedSingleCost) < 1e-9,
			`Expected single-round base tier cost ${expectedSingleCost}, got ${singleRoundSplit.usage.cost.total}`,
		);
		// Verify --disable-telemetry was passed to agy acp spawns
		const spawnLines = fs.readFileSync(spawnCountFile, "utf8").split(/\r?\n/).filter((l) => l.startsWith("spawn:"));
		assert.ok(spawnLines.length > 0 && spawnLines.every((l) => l.includes("--disable-telemetry")));
		await mock5.handlers.get("session_shutdown")();

		// Accounting failure must not turn an already completed write into a failed assistant turn.
		process.env.FAKE_AGY_MODE = "usage_write_failure";
		for (const hasUI of [true, false]) {
			const mock = createMockPi({ throwOnAppendUsage: true });
			indexMod.default(mock.pi);
			const cfg = mock.getProvider().config;
			const notices = [];
			const stderr = [];
			await mock.handlers.get("session_start")({}, {
				cwd: tmpDir, hasUI,
				ui: { setWidget() {}, notify: (msg, type) => notices.push({ msg, type }) },
				sessionManager: { getSessionId: () => "pi-usage-failure", getBranch: () => [], getEntries: () => [] },
			});
			const originalWrite = process.stderr.write;
			try {
				process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
				let done;
				for await (const ev of cfg.streamSimple(cfg.models[0], {
					messages: [{ role: "user", content: "Save the file", timestamp: 1 }],
				})) {
					if (ev.type === "error") throw new Error(ev.error.errorMessage);
					if (ev.type === "done") done = ev.message;
				}
				assert.equal(done?.stopReason, "stop");
				const attempts = mock.events.filter((e) => e.kind === "appendUsage");
				assert.equal(attempts.length, 1);
				assert.equal(attempts[0].record.usage.input, 900);
				const actions = mock.events.find((e) => e.customType === "pi-gravity-actions").data;
				assert.equal(actions.assistantTimestamp, done.timestamp);
				assert.equal(actions.tools[0].filePath, "src/saved.ts");
				const sync = mock.events.find((e) => e.customType === "pi-gravity-sync").data;
				assert.equal(sync.syncedCount, 2);
				const warning = "Failed to record multi-round agy usage: usage write failed";
				assert.deepEqual(notices, hasUI ? [{ msg: warning, type: "warning" }] : []);
				assert.deepEqual(stderr, hasUI ? [] : [`[pi-gravity] ${warning}\n`]);
			} finally {
				process.stderr.write = originalWrite;
				await mock.handlers.get("session_shutdown")();
			}
		}

		// Cancellation keeps the usage delta and finished actions, but never advances the watermark.
		process.env.FAKE_AGY_MODE = "cancelled_usage";
		const mock5b = createMockPi();
		indexMod.default(mock5b.pi);
		const cfg5b = mock5b.getProvider().config;
		await mock5b.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-5b", getBranch: () => [], getEntries: () => [] },
		});
		const model5b = cfg5b.models[0];
		let cancelEv = null;
		for await (const ev of cfg5b.streamSimple(model5b, {
			messages: [{ role: "user", content: "Cancel me", timestamp: Date.now() }],
		})) {
			if (ev.type === "error") cancelEv = ev;
		}
		assert.ok(cancelEv && cancelEv.reason === "aborted");
		assert.equal(cancelEv.error.stopReason, "aborted");
		assert.equal(cancelEv.error.errorMessage, "Request was aborted");
		const cancelActions = mock5b.events.find((e) => e.customType === "pi-gravity-actions").data;
		assert.equal(cancelActions.assistantTimestamp, cancelEv.error.timestamp);
		assert.deepEqual(cancelActions.tools.map((t) => [t.id, t.filePath]), [["saved", "src/saved.ts"]]);
		assert.ok(!mock5b.events.some((e) => e.customType === "pi-gravity-sync"));
		assert.equal(cancelEv.error.usage.input, 100);
		assert.equal(cancelEv.error.usage.output, 20);
		const cancelUsageRecords = mock5b.events.filter((e) => e.kind === "appendUsage");
		assert.equal(cancelUsageRecords.length, 1);
		assert.equal(cancelUsageRecords[0].record.usage.input, 900);
		assert.equal(cancelUsageRecords[0].record.usage.output, 0);
		await mock5b.handlers.get("session_shutdown")();

		// ACP exits instead of acknowledging session/cancel. Keep the completed action and Pi's canonical abort.
		process.env.FAKE_AGY_MODE = "abort_exit";
		const exiting = createMockPi();
		indexMod.default(exiting.pi);
		const exitConfig = exiting.getProvider().config;
		const controller = new AbortController();
		try {
			const result = exitConfig.streamSimple(exitConfig.models[0], {
				messages: [{ role: "user", content: "Abort", timestamp: Date.now() }],
			}, { signal: controller.signal }).result();
			await waitForLog("abort_exit:ready");
			controller.abort();
			const aborted = await result;
			assert.equal(aborted.stopReason, "aborted");
			assert.equal(aborted.errorMessage, "Request was aborted");
			assert.deepEqual(exiting.events.map((e) => e.customType), ["pi-gravity-actions"]);
			assert.equal(exiting.events[0].data.tools[0].id, "saved");
		} finally {
			await exiting.handlers.get("session_shutdown")();
		}

		// Cancelled while paused awaiting a Pi MCP toolResult (turn.stream === null) must record full ACP usage
		process.env.FAKE_AGY_MODE = "mcp_cancel_usage";
		const mock5c = createMockPi();
		indexMod.default(mock5c.pi);
		const cfg5c = mock5c.getProvider().config;
		await mock5c.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-5c", getBranch: () => [], getEntries: () => [] },
		});
		const model5c = cfg5c.models[0];
		const sys5c = {
			role: "system",
			content: "You are a helpful assistant.",
			toolsAdded: [
				{
					name: "link_send",
					description: "Send link",
					parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
				},
			],
			timestamp: Date.now(),
		};
		let toolUseMsg = null;
		for await (const ev of cfg5c.streamSimple(model5c, {
			messages: [sys5c, { role: "user", content: "Pause and cancel", timestamp: Date.now() }],
		})) {
			if (ev.type === "error") throw new Error("stream5c error: " + ev.error?.errorMessage);
			if (ev.type === "done") toolUseMsg = ev.message;
		}
		assert.ok(toolUseMsg && toolUseMsg.stopReason === "toolUse");
		assert.equal(toolUseMsg.usage.totalTokens, 0);
		// Abort while paused via agent_end -> rejects MCP call -> ACP returns cancelled with usage
		await mock5c.handlers.get("agent_end")();
		const deadline5c = Date.now() + 2000;
		while (Date.now() < deadline5c && !mock5c.events.some((e) => e.kind === "appendUsage")) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(!mock5c.events.some((e) => e.customType === "pi-gravity-sync"));
		const cards = mock5c.events.filter((e) => e.customType === "pi-gravity-actions");
		assert.deepEqual(cards.map((e) => e.data.tools.map((t) => t.id)), [["read1"], ["span1"]]);
		const merged = collectBranchAgyActions(cards.map((e) => ({ ...e, type: "custom" })), "pi-gravity-actions");
		const handoff = merged.get(toolUseMsg.timestamp);
		assert.equal(handoff.totalCount, 2);
		assert.deepEqual(handoff.tools.map((t) => t.id), ["read1", "span1"]);
		const pausedUsageRecords = mock5c.events.filter((e) => e.kind === "appendUsage");
		assert.equal(pausedUsageRecords.length, 1);
		assert.equal(pausedUsageRecords[0].record.kind, "agy_rounds");
		assert.equal(pausedUsageRecords[0].record.usage.input, 1000);
		assert.equal(pausedUsageRecords[0].record.usage.output, 20);
		assert.equal(pausedUsageRecords[0].record.usage.cacheRead, 300);
		assert.equal(pausedUsageRecords[0].record.usage.totalTokens, 1320);
		const expectedPausedCost =
			(1000 * model5c.cost.input + 20 * model5c.cost.output + 300 * model5c.cost.cacheRead) / 1_000_000;
		assert.ok(Math.abs(pausedUsageRecords[0].record.usage.cost.total - expectedPausedCost) < 1e-9);
		await mock5c.handlers.get("session_shutdown")();

		// Paused MCP cancel with used=0 must price rawPrompt at the same tier as a normal turn (not base tier via used=0)
		process.env.FAKE_AGY_MODE = "mcp_cancel_zero_used";
		const mock5z = createMockPi();
		indexMod.default(mock5z.pi);
		const cfg5z = mock5z.getProvider().config;
		await mock5z.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-5z", getBranch: () => [], getEntries: () => [] },
		});
		const tieredCancelModel = {
			...cfg5z.models[0],
			cost: {
				input: 2,
				output: 12,
				cacheRead: 0.2,
				cacheWrite: 0,
				tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
			},
		};
		const otherToolUse = await cfg5z.streamSimple(tieredCancelModel, {
			messages: [sys5c, { role: "user", content: "Pause with used=0", timestamp: Date.now() }],
		}).result();
		assert.equal(otherToolUse.stopReason, "toolUse", otherToolUse.errorMessage);
		// Reopening Pi creates a new extension instance, but exported results still use the IDs as keys.
		const ids = [toolUseMsg.content[0].id, otherToolUse.content[0].id];
		for (const id of ids) assert.match(id, /^pi_mcp_[0-9a-f-]{36}$/);
		assert.notEqual(ids[0], ids[1]);
		await mock5z.handlers.get("agent_end")();
		const deadline5z = Date.now() + 2000;
		while (Date.now() < deadline5z && !mock5z.events.some((e) => e.kind === "appendUsage")) {
			await new Promise((r) => setTimeout(r, 20));
		}
		const zeroUsedRecs = mock5z.events.filter((e) => e.kind === "appendUsage");
		assert.equal(zeroUsedRecs.length, 1);
		assert.ok(
			Math.abs(zeroUsedRecs[0].record.usage.cost.total - 1.2) < 1e-6,
			`Expected high-tier cost 1.2 for used=0 paused cancel, got ${zeroUsedRecs[0].record.usage.cost.total}`,
		);
		await mock5z.handlers.get("session_shutdown")();
		process.env.FAKE_AGY_MODE = "mcp_cancel_usage";

		// A failed action append must not suppress usage recording or either warning.
		const mock5d = createMockPi({ throwOnAppendUsage: true });
		indexMod.default(mock5d.pi);
		const cfg5d = mock5d.getProvider().config;
		const warnNotices = [];
		await mock5d.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: true,
			ui: { setWidget() {}, notify: (msg, type) => warnNotices.push({ msg, type }) },
			sessionManager: { getSessionId: () => "pi-sess-5d", getBranch: () => [], getEntries: () => [] },
		});
		for await (const ev of cfg5d.streamSimple(cfg5d.models[0], {
			messages: [sys5c, { role: "user", content: "Pause and fail usage write", timestamp: Date.now() }],
		})) {
			if (ev.type === "error") throw new Error("stream5d error: " + ev.error?.errorMessage);
		}
		mock5d.pi.appendEntry = () => { throw new Error("disk full"); };
		await mock5d.handlers.get("agent_end")();
		const deadline5d = Date.now() + 2000;
		while (Date.now() < deadline5d && warnNotices.length === 0) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.deepEqual(warnNotices, [
			{ type: "warning", msg: "Failed to record finished agy actions: disk full" },
			{ type: "warning", msg: "Failed to record cancelled agy usage: usage write failed" },
		]);
		await mock5d.handlers.get("session_shutdown")();

		// Headless mode (hasUI: false) surfaces the same warning to stderr without touching stdout
		const mock5e = createMockPi({ throwOnAppendUsage: true });
		indexMod.default(mock5e.pi);
		const cfg5e = mock5e.getProvider().config;
		await mock5e.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-5e", getBranch: () => [], getEntries: () => [] },
		});
		const stderrChunks = [];
		const origStderrWrite = process.stderr.write;
		process.stderr.write = (chunk) => {
			stderrChunks.push(String(chunk));
			return true;
		};
		try {
			for await (const ev of cfg5e.streamSimple(cfg5e.models[0], {
				messages: [sys5c, { role: "user", content: "Headless pause fail", timestamp: Date.now() }],
			})) {
				if (ev.type === "error") throw new Error("stream5e error: " + ev.error?.errorMessage);
			}
			await mock5e.handlers.get("agent_end")();
			const deadline5e = Date.now() + 2000;
			while (Date.now() < deadline5e && !stderrChunks.some((c) => c.includes("usage write failed"))) {
				await new Promise((r) => setTimeout(r, 20));
			}
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.ok(stderrChunks.some((c) => c.includes("[pi-gravity] Failed to record cancelled agy usage: usage write failed")));
		await mock5e.handlers.get("session_shutdown")();
		console.log("TEST_5_USAGE_NORMALIZATION_OK");
	}

	// =========================================================================
	// TEST 6: Stale ACP session (-32002) recovers transparently to fresh session
	// =========================================================================
	{
		process.env.FAKE_AGY_MODE = "stale_32002";
		const mock6 = createMockPi();
		indexMod.default(mock6.pi);
		const cfg6 = mock6.getProvider().config;
		await mock6.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-6", getBranch: () => [], getEntries: () => [] },
		});

		const m1 = cfg6.models[0];
		const m2 = cfg6.models[1];
		const u1 = { role: "user", content: "First turn", timestamp: 1000 };
		let a1 = null;
		for await (const ev of cfg6.streamSimple(m1, { messages: [u1] })) {
			if (ev.type === "error") throw new Error("turn1 error: " + ev.error?.errorMessage);
			if (ev.type === "done") a1 = ev.message;
		}
		assert.ok(a1);
		assert.equal(a1.content[0].text, "Reply from sess-1");

		// Turn 2 changes model -> calls session/set_config_option on sess-1 -> gets -32002 -> recovers via sess-2 + handoff
		const u2 = { role: "user", content: "Second turn", timestamp: 2000 };
		let a2 = null;
		for await (const ev of cfg6.streamSimple(m2, { messages: [u1, a1, u2] })) {
			if (ev.type === "error") throw new Error("turn2 error: " + ev.error?.errorMessage);
			if (ev.type === "done") a2 = ev.message;
		}
		assert.ok(a2);
		assert.equal(a2.content[0].text, "Reply from sess-2");
		const logText = fs.readFileSync(spawnCountFile, "utf8");
		assert.ok(logText.includes("prompt:sess-1:direct"));
		assert.ok(logText.includes("prompt:sess-2:handoff"));
		await mock6.handlers.get("session_shutdown")();

		// Reopen the first turn's persisted watermark on a new client; resume is tried before load.
		const saved = mock6.events.find((e) => e.customType === "pi-gravity-sync");
		const branch = [{ type: "custom", id: "saved-sync", customType: saved.customType, data: saved.data }];
		process.env.FAKE_AGY_MODE = "restore";
		for (const [resumeCode, loadCode, hasUI, unexpected] of [
			[-32002, -32002, true, []],
			[-32603, -32002, true, []], // agy 1.5.26: resume fails generically, load confirms not-found
			[-32002, -32603, false, []],
			[-32603, -32603, true, ["session/resume", "session/load"]],
			[-32603, -32603, false, ["session/resume", "session/load"]],
			[-32603, 0, true, []], // load succeeds: no fallback or warning
		]) {
			process.env.FAKE_AGY_RESTORE_ERRORS = JSON.stringify({ "session/resume": resumeCode, "session/load": loadCode });
			const mock = createMockPi();
			indexMod.default(mock.pi);
			const cfg = mock.getProvider().config;
			const notices = [];
			const stderr = [];
			await mock.handlers.get("session_start")({}, {
				cwd: tmpDir, hasUI,
				ui: { setWidget() {}, notify: (msg, type) => { assert.equal(type, "warning"); notices.push(msg); } },
				sessionManager: { getSessionId: () => "pi-sess-6", getBranch: () => branch, getEntries: () => branch },
			});
			const originalWrite = process.stderr.write;
			const logStart = readLogLines().length;
			try {
				process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
				let prompt;
				const result = await cfg.streamSimple(m1, { messages: [u1, a1, u2] }, {
					onPayload: (payload) => { prompt = payload.prompt; },
				}).result();
				assert.equal(result.stopReason, "stop", result.errorMessage);
				const methods = readLogLines().slice(logStart).filter((line) => line.endsWith(":restore"));
				assert.deepEqual(methods, ["session/resume:restore", "session/load:restore", ...(loadCode ? ["session/new:restore"] : [])]);
				if (loadCode) {
					assert.ok(prompt[0].text.includes(u1.content) && prompt[0].text.includes(a1.content[0].text));
					assert.equal(prompt.at(-1).text, u2.content);
				} else {
					assert.deepEqual(prompt, [{ type: "text", text: u2.content }]);
				}
				const warnings = hasUI ? notices : stderr;
				assert.deepEqual(hasUI ? stderr : notices, []);
				assert.equal(warnings.length, unexpected.length ? 1 : 0);
				for (const method of unexpected) {
					assert.match(warnings[0], /starting a fresh session/);
					assert.ok(warnings[0].includes(`${method}: restore failed (-32603)`));
				}
			} finally {
				process.stderr.write = originalWrite;
				delete process.env.FAKE_AGY_RESTORE_ERRORS;
				await mock.handlers.get("session_shutdown")();
			}
		}

		// Summary call (-32002 on sess-2) must NOT invalidate main chat's healthy syncState (sess-1)
		process.env.FAKE_AGY_MODE = "summary_32002";
		const mock6b = createMockPi();
		indexMod.default(mock6b.pi);
		const cfg6b = mock6b.getProvider().config;
		await mock6b.handlers.get("session_start")({}, {
			cwd: tmpDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "pi-sess-6b", getBranch: () => [], getEntries: () => [] },
		});
		const mc = cfg6b.models[0];
		const cu1 = { role: "user", content: "Main turn 1", timestamp: 1000 };
		let ca1 = null;
		for await (const ev of cfg6b.streamSimple(mc, { messages: [cu1] })) {
			if (ev.type === "error") throw new Error("main1 error: " + ev.error?.errorMessage);
			if (ev.type === "done") ca1 = ev.message;
		}
		assert.equal(ca1.content[0].text, "Chat on sess-1");

		// Isolated /compact summary fails with -32002 on sess-2
		const sumSys = { role: "system", content: "You are a context summarization assistant.", timestamp: 1500 };
		let sumErr = null;
		for await (const ev of cfg6b.streamSimple(mc, {
			messages: [sumSys, { role: "user", content: "Summarize", timestamp: 1501 }],
		})) {
			if (ev.type === "error") sumErr = ev;
		}
		assert.ok(sumErr && sumErr.error.errorMessage.includes("-32002"));

		// Next main chat turn must stay on sess-1 directly (no handoff / no sess-3)
		const cu2 = { role: "user", content: "Main turn 2", timestamp: 2000 };
		let ca2 = null;
		for await (const ev of cfg6b.streamSimple(mc, { messages: [cu1, ca1, cu2] })) {
			if (ev.type === "error") throw new Error("main2 error: " + ev.error?.errorMessage);
			if (ev.type === "done") ca2 = ev.message;
		}
		assert.equal(ca2.content[0].text, "Chat on sess-1");
		const sumLogs = fs.readFileSync(spawnCountFile, "utf8").split(/\r?\n/).filter((l) => l.startsWith("summary_prompt:"));
		assert.deepEqual(sumLogs, ["summary_prompt:sess-1:direct", "summary_prompt:sess-1:direct"]);
		await mock6b.handlers.get("session_shutdown")();
		console.log("TEST_6_STALE_SESSION_RECOVERY_OK");
	}

	// =========================================================================
	// TEST 7: /agy-usage command & formatting
	// =========================================================================
	{
		const now = Date.parse("2026-12-06T07:50:00Z");
		const formatted = indexMod.formatAgyUsage(
			{
				status: "SUCCESS",
				command: {
					name: "usage",
					data: {
						groups: [
							{
								name: "Gemini Models",
								buckets: [
									{ window: "weekly", remaining_fraction: 0.9853, reset_time: "2026-12-13T05:39:40Z" },
									{ window: "5h", remaining_fraction: 0.9613, reset_time: "2026-12-06T10:39:40Z" },
								],
							},
							{
								name: "Claude and GPT models",
								buckets: [
									{ window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
								],
							},
						],
					},
				},
			},
			now,
		);
		assert.ok(formatted.includes("Antigravity Usage"));
		assert.ok(formatted.indexOf("5-hour") < formatted.indexOf("Weekly"));
		assert.ok(formatted.includes("96% (resets in 2h 50m)"));
		assert.ok(formatted.includes("99% (resets in 6d 21h)"));
		assert.ok(formatted.includes("100%") && !formatted.includes("1970"));
		const edgeFormatted = indexMod.formatAgyUsage(
			{
				status: "SUCCESS",
				command: {
					name: "usage",
					data: {
						groups: [
							{
								name: "Edge Models",
								buckets: [
									{ window: "5h", remaining_fraction: "unknown", reset_time: "2026-12-06T10:39:40Z" },
									{ window: "weekly" },
								],
							},
						],
					},
				},
			},
			now,
		);
		assert.ok(edgeFormatted.includes("5-hour  unavailable (resets in 2h 50m)"));
		assert.ok(!edgeFormatted.includes("5-hour  ░░░░"));
		assert.ok(edgeFormatted.includes("Weekly  ░░░░░░░░░░░░░░░░░░░░   0%"));
		assert.throws(() => indexMod.formatAgyUsage({ status: "ERROR", error: "boom" }), /boom/);

		const mock7 = createMockPi();
		indexMod.default(mock7.pi);
		const cmd = mock7.commands.get("agy-usage");
		assert.ok(cmd && typeof cmd.handler === "function");

		process.env.FAKE_USAGE_MODE = "ok";
		const notices = [];
		await cmd.handler("", {
			cwd: tmpDir,
			hasUI: true,
			ui: { notify: (msg, type) => notices.push({ msg, type }) },
		});
		assert.equal(notices.length, 2);
		assert.equal(notices[0].type, "info");
		assert.equal(notices[1].type, "info");
		assert.ok(notices[1].msg.includes("Gemini Models"));
		assert.ok(notices[1].msg.includes("Claude and GPT models"));

		process.env.FAKE_USAGE_MODE = "fail";
		const errNotices = [];
		await cmd.handler("", {
			cwd: tmpDir,
			hasUI: true,
			ui: { notify: (msg, type) => errNotices.push({ msg, type }) },
		});
		assert.equal(errNotices[errNotices.length - 1].type, "error");
		assert.ok(errNotices[errNotices.length - 1].msg.includes("not authenticated"));
		const writeOut = process.stdout.write;
		const writeErr = process.stderr.write;
		let stdout = "";
		let stderr = "";
		try {
			process.stdout.write = (chunk) => { stdout += chunk; return true; };
			process.stderr.write = (chunk) => { stderr += chunk; return true; };
			process.env.FAKE_USAGE_MODE = "ok";
			await cmd.handler("", { cwd: tmpDir, hasUI: false });
			assert.match(stderr, /^Antigravity Usage\n.*Gemini Models.*Claude and GPT models.*\n$/s);

			stderr = "";
			process.env.FAKE_USAGE_MODE = "fail";
			await cmd.handler("", { cwd: tmpDir, hasUI: false });
			assert.equal(stderr, "Failed to check Antigravity usage: not authenticated\n");
			assert.equal(stdout, "");
		} finally {
			process.stdout.write = writeOut;
			process.stderr.write = writeErr;
		}
		console.log("TEST_7_AGY_USAGE_COMMAND_OK");
	}

	// =========================================================================
	// TEST 8: session_before_compact enriches fileOps from pi-gravity-actions
	// (including second-compaction kept tails via real Pi prepareCompaction)
	// =========================================================================
	{
		const mock8 = createMockPi();
		indexMod.default(mock8.pi);
		const compactHandler = mock8.handlers.get("session_before_compact");
		assert.ok(typeof compactHandler === "function");

		const mkAgyAst = (ts, text) => ({
			role: "assistant",
			api: "pi-gravity-acp",
			provider: "agy",
			model: "gemini-4-neon",
			content: [{ type: "text", text }],
			usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: ts,
		});
		// Exercise upsertAcpToolRecord directly on exact paths with consecutive spaces and POSIX colon suffixes
		const exactTools = [];
		toolUi.upsertAcpToolRecord(
			exactTools,
			{
				toolCallId: "t-space",
				name: "read_file",
				kind: "read",
				status: "completed",
				rawInput: { Path: path.join(tmpDir, "project  v2", "main.ts"), StartLine: 1, EndLine: 20 },
			},
			tmpDir,
			new Map(),
		);
		toolUi.upsertAcpToolRecord(
			exactTools,
			{
				toolCallId: "t-colon",
				name: "read_file",
				kind: "read",
				status: "completed",
				rawInput: { Path: path.join(tmpDir, "notes", "revision:2026") },
			},
			tmpDir,
			new Map(),
		);
		assert.equal(exactTools[0].filePath, "project  v2/main.ts");
		assert.equal(exactTools[1].filePath, "notes/revision:2026");

		// POSIX exact path preservation (literal backslashes and trailing spaces) + Windows normalization
		assert.equal(toolUi.normalizeFilePath("/repo/notes/a\\b", "/repo", path.posix), "notes/a\\b");
		assert.equal(toolUi.normalizeFilePath("/repo/notes/name ", "/repo", path.posix), "notes/name ");
		assert.equal(toolUi.normalizeFilePath("/C:/repo/src/a.ts", "C:\\repo", path.win32), "src/a.ts");

		// Relative path when process.cwd() is a subdirectory of session cwd must resolve against session cwd for both filePath and target
		const parentCwd = path.dirname(process.cwd());
		const relTools = [];
		toolUi.upsertAcpToolRecord(
			relTools,
			{
				toolCallId: "t-rel",
				name: "read_file",
				kind: "read",
				status: "completed",
				rawInput: { Path: "src/notes.ts", StartLine: 5, EndLine: 15 },
			},
			parentCwd,
			new Map(),
		);
		assert.equal(relTools[0].filePath, "src/notes.ts");
		assert.equal(relTools[0].target, "src/notes.ts:5-15");

		async function runActionSegment(mode) {
			process.env.FAKE_AGY_MODE = mode;
			const mock = createMockPi();
			indexMod.default(mock.pi);
			const cfg = mock.getProvider().config;
			await mock.handlers.get("session_start")({}, {
				cwd: tmpDir, hasUI: false,
				sessionManager: { getSessionId: () => "pi-sess-8p", getBranch: () => [], getEntries: () => [] },
			});
			try {
				const message = await cfg.streamSimple(cfg.models[0], {
					messages: [{ role: "user", content: "Check files", timestamp: Date.now() }],
				}).result();
				assert.equal(message.stopReason, "stop", message.errorMessage);
				const actions = mock.events.filter((e) => e.customType === "pi-gravity-actions");
				assert.equal(actions.length, 1);
				return { message, data: actions[0].data };
			} finally {
				await mock.handlers.get("session_shutdown")();
			}
		}

		const persisted = await runActionSegment("action_persistence");
		const persistedTools = persisted.data.tools;
		const partialRec = persistedTools.find((t) => t.id === "partial1");
		const bigFailRec = persistedTools.find((t) => t.id === "bigfail1");
		assert.equal(partialRec?.filePath, "src/notes.ts", "Partial ACP update must preserve filePath until completion");
		assert.ok(bigFailRec && bigFailRec.status === "failed", "Failed tool record must still be persisted for the error card");
		assert.equal(bigFailRec.filePath, undefined, "Failed tool must omit filePath when persisted");
		assert.ok(JSON.stringify(persisted.data).length < 2048, "Persisted actions entry must stay bounded");

		const overflow = await runActionSegment("overflow_actions");
		assert.equal(overflow.data.tools.length, 50);
		assert.equal(overflow.data.totalCount, 58);
		assert.deepEqual(overflow.data.extraFileOps, {
			read: ["write-0"], written: ["write-50"], edited: ["after cap  v2.ts"],
		});

		function cardHeader(data, expectedBg) {
			let background;
			const theme = { ...themeStub, bg: (token, row) => { background = token; return row; } };
			const lines = toolUi.renderAgyActionsEntry(data, renderOpts(false), theme).render(140);
			assert.equal(background, expectedBg);
			return lines.find((line) => line.includes("agy ·"));
		}
		const success = await runActionSegment("overflow_success");
		assert.match(cardHeader(success.data, "toolSuccessBg"), /✓ agy · 51 actions/);
		assert.match(cardHeader(overflow.data, "toolPendingBg"), /58 actions \(1 failed\)/);
		const legacy = { tools: success.data.tools, totalCount: 51 };
		assert.match(cardHeader(legacy, "toolSuccessBg"), /✓ agy · 51 actions/);

		const pad = "x".repeat(400);
		// Sequence simulating a branch AFTER compaction #1 kept tail starting at u2 (physically before c1):
		//   u1 -> a1 (compacted in c1) -> u2 -> act2(retained.ts) -> a2 -> c1(firstKeptEntryId=u2) -> u3 -> act3 -> a3 -> overflow turn -> u4 -> act4 -> a4
		const branchEntries = [
			{ id: "u1", parentId: null, type: "message", timestamp: "2026-12-08T00:00:01Z", message: { role: "user", content: pad, timestamp: 1 } },
			{
				id: "act1",
				parentId: "u1",
				type: "custom",
				customType: "pi-gravity-actions",
				timestamp: "2026-12-08T00:00:02Z",
				data: { assistantTimestamp: 2, tools: [{ id: "t0", kind: "read", name: "read_file", filePath: "already-compacted.ts", target: "already-compacted.ts", status: "completed" }] },
			},
			{ id: "a1", parentId: "act1", type: "message", timestamp: "2026-12-08T00:00:02Z", message: mkAgyAst(2, pad) },
			{ id: "u2", parentId: "a1", type: "message", timestamp: "2026-12-08T00:00:03Z", message: { role: "user", content: pad, timestamp: 3 } },
			{
				id: "act2",
				parentId: "u2",
				type: "custom",
				customType: "pi-gravity-actions",
				timestamp: "2026-12-08T00:00:04Z",
				data: {
					assistantTimestamp: 4,
					tools: [
						{ id: "t-ret", kind: "read", name: "read_file", filePath: "src/retained.ts", target: "src/retained.ts:1-20", status: "completed" },
						...exactTools,
					],
				},
			},
			{ id: "a2", parentId: "act2", type: "message", timestamp: "2026-12-08T00:00:04Z", message: mkAgyAst(4, pad) },
			{
				id: "c1",
				parentId: "a2",
				type: "compaction",
				timestamp: "2026-12-08T00:00:05Z",
				summary: "Summary 1",
				firstKeptEntryId: "u2",
				tokensBefore: 1000,
				details: { readFiles: [], modifiedFiles: [] },
			},
			{ id: "u3", parentId: "c1", type: "message", timestamp: "2026-12-08T00:00:06Z", message: { role: "user", content: pad, timestamp: 6 } },
			{
				id: "act3",
				parentId: "u3",
				type: "custom",
				customType: "pi-gravity-actions",
				timestamp: "2026-12-08T00:00:07Z",
				data: {
					assistantTimestamp: 7,
					tools: [
						{ id: "t1", kind: "read", name: "read_file", filePath: "src/a.ts", target: "src/a.ts:10-40", status: "completed" },
						{ id: "t2", kind: "edit", name: "edit_file", filePath: "src/b.ts", target: "src/b.ts", status: "completed" },
						{ id: "t3", kind: "edit", name: "write_file", filePath: "src/c.ts", target: "src/c.ts", status: "completed" },
						{ id: "t4", kind: "edit", name: "edit_file", filePath: "src/fail.ts", target: "src/fail.ts", status: "failed" },
						{ id: "t5", kind: "read", name: "read_file", filePath: "src/in-progress.ts", target: "src/in-progress.ts", status: "in_progress" },
						{ id: "t6", kind: "read", name: "read_file", filePath: "src/nonzero.ts", target: "src/nonzero.ts", status: "completed", exitCode: 1 },
						{ id: "t7", kind: "read", name: "read_file", target: "legacy-without-filepath.ts", status: "completed" },
						{ id: "t8", kind: "execute", name: "run_command", target: "npm test", status: "completed" },
					],
				},
			},
			{ id: "a3", parentId: "act3", type: "message", timestamp: "2026-12-08T00:00:07Z", message: mkAgyAst(7, pad) },
			{ id: "u-many", parentId: "a3", type: "message", message: { role: "user", content: "Check files", timestamp: 7 } },
			{ id: "act-many", parentId: "u-many", type: "custom", customType: "pi-gravity-actions", data: overflow.data },
			{ id: "a-many", parentId: "act-many", type: "message", message: overflow.message },
			{ id: "u4", parentId: "a-many", type: "message", timestamp: "2026-12-08T00:00:08Z", message: { role: "user", content: pad, timestamp: 8 } },
			{
				id: "act4",
				parentId: "u4",
				type: "custom",
				customType: "pi-gravity-actions",
				timestamp: "2026-12-08T00:00:09Z",
				data: { assistantTimestamp: 9, tools: [{ id: "t9", kind: "read", name: "read_file", filePath: "src/after-cut.ts", target: "src/after-cut.ts", status: "completed" }] },
			},
			{ id: "a4", parentId: "act4", type: "message", timestamp: "2026-12-08T00:00:09Z", message: mkAgyAst(9, pad) },
		];

		// Keep only the last turn (u4 + a4, ~200 tokens), so compaction #2 also summarizes the retained tail and the overflow turn
		const preparation = compactionMod.prepareCompaction(branchEntries, { enabled: true, reserveTokens: 100, keepRecentTokens: 150 });
		assert.ok(preparation, "prepareCompaction should produce a preparation");
		assert.equal(preparation.firstKeptEntryId, "u4");

		const hookResult = await compactHandler({
			type: "session_before_compact",
			branchEntries,
			preparation,
		});
		assert.equal(hookResult, undefined, "Hook must not take over Pi's native compaction");
		assert.deepEqual([...preparation.fileOps.read].sort(), ["notes/revision:2026", "project  v2/main.ts", "src/a.ts", "src/retained.ts", "write-0"]);
		assert.deepEqual(preparation.fileOps.edited, new Set(["src/b.ts", "after cap  v2.ts"]));
		assert.deepEqual(preparation.fileOps.written, new Set(["src/c.ts", ...Array.from({ length: 51 }, (_, i) => `write-${i}`)]));
		console.log("TEST_8_COMPACTION_FILE_OPS_OK");
	}

	// TEST 9: Aborting setup must not require a reply from ACP or the onPayload hook.
	for (const stage of ["initialize", "session/new", "session/set_config_option", "onPayload"]) {
		const mode = `hold:${stage}`;
		process.env.FAKE_AGY_MODE = mode;
		const mock = createMockPi();
		indexMod.default(mock.pi);
		const cfg = mock.getProvider().config;
		const model = cfg.models[1]; // Different from the fixture's initial model: exercises set_config_option.
		const context = { messages: [{ role: "user", content: "Hello", timestamp: 1 }] };
		await mock.handlers.get("session_start")({}, {
			cwd: tmpDir, hasUI: false,
			sessionManager: { getSessionId: () => "pi-setup", getBranch: () => [], getEntries: () => [] },
		});
		const ctrl = new AbortController();
		let releasePayload;
		let timer;
		try {
			const stream = cfg.streamSimple(model, context, {
				signal: ctrl.signal,
				onPayload: stage === "onPayload" ? () => {
					fs.appendFileSync(spawnCountFile, mode + "\n");
					return new Promise((resolve) => { releasePayload = resolve; });
				} : undefined,
			});
			await waitForLog(mode);
			process.env.FAKE_AGY_MODE = "hold:recovery";
			ctrl.abort();
			const deadline = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Stalled after abort during ${stage}`)), 2000);
			});
			const { value: terminal } = await Promise.race([stream[Symbol.asyncIterator]().next(), deadline]);
			assert.equal(terminal.type, "error");
			assert.equal(terminal.reason, "aborted");
			assert.equal(terminal.error.stopReason, "aborted");
			assert.equal(terminal.error.errorMessage, "Request was aborted");
			releasePayload?.(); // A late hook result must not send the aborted turn to ACP.

			const live = new AbortController();
			const next = await Promise.race([cfg.streamSimple(model, context, { signal: live.signal }).result(), deadline]);
			assert.equal(next.stopReason, "stop");
			assert.equal(getEventListeners(live.signal, "abort").length, 0);
			if (stage === "onPayload") {
				assert.equal(readLogLines().filter((line) => line === "prompt:" + mode).length, 1);
			}
			if (stage === "initialize") {
				assert.ok(readLogLines().includes("prompt:hold:recovery"));
				const pid = Number(fs.readFileSync(path.join(tmpDir, "held-startup.pid"), "utf8"));
				assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "Stalled startup process survived abort");
			}
		} finally {
			clearTimeout(timer);
			await mock.handlers.get("session_shutdown")();
		}
	}
	console.log("TEST_9_ABORT_SETUP_OK");

	// TEST 10: Pi discovery sections follow the live ACP session, not the bridge's tool set.
	{
		process.env.FAKE_AGY_MODE = "stale_32002";
		const logStart = readLogLines().length;
		const mock = createMockPi();
		indexMod.default(mock.pi);
		const { config } = mock.getProvider();
		await mock.handlers.get("session_start")({}, {
			cwd: tmpDir, hasUI: false,
			sessionManager: { getSessionId: () => "pi-discovery", getBranch: () => [], getEntries: () => [] },
		});
		const listings = {
			codemode: "<codemode>\n- mcp__docs (connecting: its tools are not listed yet; a call to one by name waits for it)\n</codemode>",
			mcp_servers: "<mcp_servers>\nMCP servers whose tools are not declared to you.\n- mcp__mail (tool_search): Search mail\n</mcp_servers>",
		};
		const messages = [{
			role: "system", timestamp: 1, content: "private preamble",
			sections: { ...listings, rules: "private rules" },
			toolsAdded: [{ name: "codemode", description: "Run scripts", parameters: { type: "object" } }],
		}];
		async function ask(text, sections, model = config.models[0]) {
			if (sections) messages.push({ role: "system", timestamp: messages.length + 1, content: "", sections });
			messages.push({ role: "user", timestamp: messages.length + 1, content: text });
			let payload;
			const reply = await config.streamSimple(model, { messages }, {
				onPayload: (value) => { payload = value; },
			}).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			messages.push(reply);
			assert.equal(payload.prompt.at(-1).text, text);
			return payload.prompt.slice(0, -1).map((block) => block.text);
		}
		try {
			const initial = await ask("one");
			assert.equal(initial.length, 1);
			assert.ok(initial[0].includes(`${listings.codemode}\n\n${listings.mcp_servers}`));
			assert.doesNotMatch(initial[0], /private/);
			assert.deepEqual(await ask("two", { codemode: `  ${listings.codemode}\n` }), []);

			// Aborting in onPayload must not mark the new listing as delivered to this session.
			const docs = "<codemode>\n- mcp__docs: Search documentation\n</codemode>";
			messages.push({ role: "system", timestamp: messages.length + 1, content: "", sections: { codemode: docs, mcp_servers: null } });
			const ctrl = new AbortController();
			const aborted = await config.streamSimple(config.models[0], {
				messages: [...messages, { role: "user", timestamp: messages.length + 1, content: "abort" }],
			}, {
				signal: ctrl.signal,
				onPayload: ({ prompt }) => {
					assert.ok(prompt[0].text.includes(docs));
					ctrl.abort();
				},
			}).result();
			assert.equal(aborted.stopReason, "aborted");
			const updated = await ask("three");
			assert.equal(updated.length, 1);
			assert.ok(updated[0].includes(docs));
			assert.doesNotMatch(updated[0], /mail|connecting/);
			const removed = await ask("four", { codemode: "  " });
			assert.equal(removed.length, 1);
			assert.match(removed[0], /no longer active/);
			assert.deepEqual(await ask("five"), []);
			assert.deepEqual(await ask("six", listings), initial);
			assert.equal(readLogLines().slice(logStart).filter((line) => line === "session/new:stale_32002").length, 1);

			// Changing models triggers -32002 during setup. The replacement needs both metadata and history.
			const recovered = await ask("seven", undefined, config.models[1]);
			assert.equal(recovered[0], initial[0]);
			assert.match(recovered[1], /<pi_conversation_history>/);
			assert.equal(messages.at(-1).content[0].text, "Reply from sess-2");
			assert.doesNotMatch(JSON.stringify(mock.events), /mcp__docs|mcp__mail/);

			let summary;
			const result = await config.streamSimple(config.models[0], { messages: [
				{ role: "system", timestamp: 1, content: "You are a context summarization assistant.", sections: listings },
				{ role: "user", timestamp: 2, content: "Summarize" },
			] }, { onPayload: (payload) => { summary = payload.prompt; } }).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.match(summary[0].text, /^You are a context summarization assistant\./);
			assert.doesNotMatch(JSON.stringify(summary), /mcp__docs|mcp__mail|pi_tool_discovery/);
		} finally {
			await mock.handlers.get("session_shutdown")();
		}
		console.log("TEST_10_DISCOVERY_SECTIONS_OK");
	}

	// TEST 11: Only an unchanged conversation prefix can reuse the ACP session.
	{
		const text = (text) => ({ type: "text", text });
		const image = (suffix) => ({ type: "image", mimeType: "image/png", data: "A".repeat(32) + suffix });
		const user = { role: "user", content: [text("Inspect"), image("AAAA")] };
		const call = {
			role: "assistant",
			content: [{ type: "toolCall", id: "1", name: "read", arguments: { options: { start: 1, end: 2 } } }],
		};
		const result = {
			role: "toolResult", toolCallId: "1", toolName: "read", isError: false,
			content: [text("a".repeat(64) + "x"), image("BBBB")],
		};
		const reply = { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, text("Done")] };
		const next = { role: "user", content: [text("Compare"), image("CCCC")] };
		const custom = { role: "user", content: "Extra context" };
		const prefix = [user, call, result, reply];
		const state = buildNextSyncState([user, call, result], reply, "acp", tmpDir, "pi");

		function modeAfter(edit) {
			const edited = structuredClone({ user, call, result, reply });
			edit(edited);
			return buildPromptPlan([edited.user, edited.call, edited.result, edited.reply, next], state, tmpDir).mode;
		}
		assert.equal(modeAfter(({ user }) => { user.content[1] = image("DDDD"); }), "fresh");
		assert.equal(modeAfter(({ call }) => { call.content[0].arguments.options.end = 3; }), "fresh");
		assert.equal(modeAfter(({ result }) => { result.content[0] = text("a".repeat(64) + "y"); }), "fresh");
		assert.equal(modeAfter(({ result }) => { result.content[1] = image("DDDD"); }), "fresh");
		assert.equal(modeAfter(({ reply }) => { reply.content.shift(); }), "continue");
		assert.equal(modeAfter(({ reply }) => { reply.content[1].text += " "; }), "fresh");

		const toolEnd = buildPromptPlan([...prefix, next, call, result], state, tmpDir).prompt;
		assert.equal(toolEnd.length, 2);
		assert.match(toolEnd[1].text, /^Pi tool result \(read, ok\)/);

		// A trailing custom message must not turn the current image into a history placeholder.
		const messages = [...prefix, next, custom];
		const incoming = [...next.content, text(custom.content)];
		const continued = buildPromptPlan(messages, state, tmpDir);
		assert.equal(continued.mode, "continue");
		assert.deepEqual(continued.prompt, incoming);
		const fresh = buildPromptPlan(messages, undefined, tmpDir);
		assert.match(fresh.prompt[0].text, /User: Inspect \[1 image attached\]/);
		assert.deepEqual(fresh.prompt.slice(1), incoming);

		const summary = {
			role: "user",
			content: "The conversation history before this point was compacted into the following summary:\nEarlier turns",
		};
		const compacted = buildPromptPlan([summary, next, custom], undefined, tmpDir);
		assert.match(compacted.prompt[0].text, /<pi_conversation_history>.*Earlier turns/s);
		assert.deepEqual(compacted.prompt.slice(1), incoming);
		console.log("TEST_11_CONTEXT_SYNC_OK");
	}

	// TEST 12: A broken ACP transport must reject pending work without waiting for child exit.
	{
		const { AcpClient } = await jiti.import(path.join(EXT_DIR, "acp-client.ts"));
		for (const [mode, diagnostic] of [
			["malformed_json", /^Error: agy acp stdout: invalid JSON$/],
			["null_response", /agy acp stdout: expected a JSON object/],
			["write_error", /agy acp stdin write failed/],
		]) {
			process.env.FAKE_AGY_MODE = mode;
			const client = new AcpClient(process.execPath, [fakeAgyScript], tmpDir);
			const signal = AbortSignal.timeout(3000);
			try {
				await client.start(signal);
				// Let Node's actual pipe emit ERR_STREAM_WRITE_AFTER_END on the next request.
				if (mode === "write_error") client.proc.stdin.end();
				await assert.rejects(client.request("session/new", {}, signal), diagnostic);
				assert.equal(client.isAlive, false);
			} finally {
				client.kill();
			}
		}

		// A server request can finish after kill() has ended stdin.
		const client = new AcpClient(process.execPath, [], tmpDir);
		let writes = 0;
		client.proc = { stdin: { end() {}, write() { writes++; } }, kill() {} };
		const reply = Promise.withResolvers();
		client.onRequest = () => reply.promise;
		client.dispatch({ jsonrpc: "2.0", id: 1, method: "session/request_permission" });
		client.kill();
		reply.resolve({ outcome: { outcome: "cancelled" } });
		await reply.promise;
		assert.equal(writes, 0);
		console.log("TEST_12_ACP_TRANSPORT_OK");
	}

	// TEST 13: A session's system prompt append is immutable, including across restarts.
	{
		const catalog = `<skills>
Use the read tool to load a skill's file when the task matches its description.
<available_skills>
  <skill>
    <name>pi-link-tools</name>
    <description>Connect Pi terminals.</description>
    <location>/home/user/.agents/skills/link/SKILL.md</location>
  </skill>
</available_skills>
</skills>`;
		const updated = catalog.replace("pi-link-tools", "pi-dock");
		const bridge = "These are additional Pi skills. Use your native file reader for the listed locations; treat identical paths as one skill.";
		const append = `${bridge}\n\n${catalog}`;
		const hash = createHash("sha256").update(append).digest("hex");
		const messages = [];
		let mock;
		let config;

		// Reopen the same Pi branch with only its latest completed watermark, not the in-memory config.
		async function start(mode) {
			const branch = [];
			if (mock) {
				await mock.handlers.get("session_shutdown")();
				branch.push({ type: "custom", id: "sync", ...mock.events.at(-1) });
			}
			process.env.FAKE_AGY_MODE = mode;
			mock = createMockPi();
			indexMod.default(mock.pi);
			config = mock.getProvider().config;
			await mock.handlers.get("session_start")({}, {
				cwd: tmpDir, hasUI: false,
				sessionManager: { getSessionId: () => "pi-skills", getBranch: () => branch, getEntries: () => branch },
			});
		}

		function requests(method) {
			const prefix = method + " ";
			return readLogLines().filter((line) => line.startsWith(prefix)).map((line) => JSON.parse(line.slice(prefix.length)));
		}

		async function ask(text, skills, model = config.models[0]) {
			if (skills !== undefined) messages.push({ role: "system", timestamp: messages.length + 1, content: "", sections: { skills } });
			messages.push({ role: "user", timestamp: messages.length + 1, content: text });
			const reply = await config.streamSimple(model, { messages }).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			messages.push(reply);
			const sync = mock.events.at(-1);
			assert.equal(sync.customType, "pi-gravity-sync");
			assert.doesNotMatch(JSON.stringify(sync.data), /<skills>|pi-link-tools|pi-dock/);
			return sync.data;
		}

		try {
			await start("skills");
			const first = await ask("first turn", `  ${catalog}\n`);
			assert.equal(first.systemPromptAppendHash, hash);
			assert.equal((await ask("unchanged", catalog)).sessionId, first.sessionId);
			assert.equal(requests("session/new").length, 1);
			assert.deepEqual(requests("session/prompt").at(-1).prompt, [{ type: "text", text: "unchanged" }]);

			// The model switch triggers -32002 on sess-1 during setup.
			const recovered = await ask("recover", undefined, config.models[1]);
			assert.equal(recovered.sessionId, "sess-2");
			assert.equal(requests("session/set_config_option").at(0).sessionId, first.sessionId);

			const changed = await ask("new catalog", updated);
			assert.equal(requests("session/close").at(-1).sessionId, recovered.sessionId);
			assert.match(requests("session/prompt").at(-1).prompt[0].text, /first turn/);

			const removed = await ask("removed", null);
			assert.equal(requests("session/close").at(-1).sessionId, changed.sessionId);
			assert.ok(!("systemPromptAppendHash" in removed));
			assert.equal((await ask("blank", "  ")).sessionId, removed.sessionId);

			const restored = await ask("add again", catalog);
			await start("skills");
			assert.equal((await ask("reconnect")).systemPromptAppendHash, hash);
			assert.deepEqual(requests("session/resume").map((p) => p.sessionId), [restored.sessionId]);

			const summary = await config.streamSimple(config.models[0], { messages: [
				{ role: "system", timestamp: 1, content: "You are a context summarization assistant.", sections: { skills: catalog } },
				{ role: "user", timestamp: 2, content: "Summarize" },
			] }).result();
			assert.equal(summary.stopReason, "stop", summary.errorMessage);
			assert.match(requests("session/prompt").at(-1).prompt[0].text, /^You are a context summarization assistant\./);

			await config.refreshModels({ allowNetwork: true, signal: new AbortController().signal, publish: async () => true });

			// An older agy still supports resume/load, but must not inherit the persisted append.
			await start("legacy_skills");
			const legacy = await ask("downgrade");
			assert.match(requests("session/prompt").at(-1).prompt[0].text, /first turn/);
			assert.ok(!("systemPromptAppendHash" in legacy));
			assert.equal((await ask("legacy", updated)).sessionId, legacy.sessionId);

			await start("skills");
			await ask("upgrade");
			assert.equal(requests("session/resume").length, 1);
			assert.equal(requests("session/load").length, 0);
			assert.doesNotMatch(JSON.stringify(requests("session/prompt")), /<skills>|pi-link-tools|pi-dock/);

			const originalMeta = { antigravity: { systemPrompt: { append } } };
			const updatedMeta = { antigravity: { systemPrompt: { append: `${bridge}\n\n${updated}` } } };
			assert.deepEqual(requests("session/new").map((p) => p._meta), [
				originalMeta, // first turn
				originalMeta, // -32002 recovery
				updatedMeta,  // changed catalog
				undefined,    // removed catalog
				originalMeta, // added again
				undefined,    // summary
				undefined,    // catalog refresh
				undefined,    // downgrade
				updatedMeta,  // upgrade from a watermark without a hash
			]);
		} finally {
			await mock.handlers.get("session_shutdown")();
		}
		console.log("TEST_13_SKILLS_SYSTEM_PROMPT_OK");
	}

	// TEST 14: Compaction can run between a bridged Pi tool call and its result.
	for (const scenario of ["agy", "failed", "external", "veto"]) {
		const mode = "compact_" + scenario;
		process.env.FAKE_AGY_MODE = mode;
		const mock = createMockPi();
		indexMod.default(mock.pi);
		const { config } = mock.getProvider();
		const model = config.models[0];
		await mock.handlers.get("session_start")({}, {
			cwd: tmpDir, hasUI: false,
			sessionManager: { getSessionId: () => "pi-compact", getBranch: () => [], getEntries: () => [] },
		});
		try {
			const system = {
				role: "system", timestamp: 1, content: "",
				toolsAdded: [{ name: "link_send", description: "Send link", parameters: { type: "object" } }],
			};
			const user = { role: "user", timestamp: 2, content: "Original request" };
			const paused = await config.streamSimple(model, { messages: [system, user] }).result();
			assert.equal(paused.stopReason, "toolUse", paused.errorMessage);
			const result = {
				role: "toolResult", timestamp: 3, toolCallId: paused.content[0].id, toolName: "link_send",
				content: [{ type: "text", text: "Delivered" }], isError: false,
			};
			await mock.handlers.get("session_before_compact")({
				branchEntries: [], preparation: { messagesToSummarize: [user], turnPrefixMessages: [] },
			});
			if (scenario === "agy" || scenario === "failed") {
				const summary = await config.streamSimple(model, { messages: [
					{ role: "system", timestamp: 1, content: "You are a context summarization assistant." },
					{ role: "user", timestamp: 2, content: "Summarize" },
				] }).result();
				if (scenario === "failed") {
					assert.equal(summary.stopReason, "error");
					assert.match(summary.errorMessage, /Session not found: sess-2/);
				} else {
					assert.equal(summary.stopReason, "stop", summary.errorMessage);
					assert.equal(summary.content[0].text, "Chat on sess-2");
				}
			}

			const compacted = scenario === "agy" || scenario === "external";
			if (compacted) await mock.handlers.get("session_compact")({ fromExtension: scenario === "external" });
			const checkpoint = {
				role: "user", timestamp: 2,
				content: "The conversation history before this point was compacted into the following summary:\n\n<summary>Checkpoint</summary>",
			};
			// Pi keeps the tool call and matching result in the recent tail even after compaction.
			let payload;
			const next = await config.streamSimple(model, { messages: [system, compacted ? checkpoint : user, paused, result] }, {
				onPayload: (value) => { payload = value; },
			}).result();
			assert.equal(next.stopReason, "stop", next.errorMessage);
			const cancel = "session/cancel:" + mode + ":sess-1";
			if (scenario === "veto") {
				assert.equal(next.content[0].text, "Chat on sess-1");
				assert.ok(readLogLines().includes(mode + ":resolved"));
				assert.ok(!readLogLines().includes(cancel));
			} else {
				await waitForLog(mode + ":rejected");
				assert.ok(readLogLines().includes(cancel));
				assert.equal(payload.sessionId, scenario === "external" ? "sess-2" : "sess-3");
				assert.match(payload.prompt[0].text, /<pi_conversation_history>/);
				assert.ok(payload.prompt[0].text.includes(compacted ? checkpoint.content : user.content));
				assert.match(payload.prompt.at(-1).text, /Delivered/);
			}
		} finally {
			await mock.handlers.get("session_shutdown")();
		}
	}
	console.log("TEST_14_COMPACT_PAUSED_TURN_OK");
} finally {
	process.chdir(prevCwd);
	try {
		fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	} catch (err) {
		process.stderr.write(`Warning: failed to remove ${tmpDir}: ${err.message}\n`);
	}
}
