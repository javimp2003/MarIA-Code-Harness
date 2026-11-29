import { afterEach, describe, expect, it, vi } from "bun:test";

import { Agent, type AgentTool, type AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import type { Api, AssistantMessage, Context, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcAskSelectionController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-ask-selection";
import type {
	RpcAskSelectionDeltaFrame,
	RpcAskSelectionToolFrame,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgToolsApproval } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const API = "test-ask-selection";

interface Request {
	model: string;
	context: Context;
	payload: unknown;
}

function modelAt(id: string, baseUrl: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: API,
		provider: "driver-ia",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_768,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
}

/** Answers every request with `chunks` and records what the provider would have sent. */
function serve(chunks: string[]): Request[] {
	const requests: Request[] = [];
	registerCustomApi(API, (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		void (async () => {
			const payload = await options?.onPayload?.({ model: model.id }, model);
			requests.push({ model: model.id, context, payload });
			const message = createAssistantMessage(chunks.join(""));
			for (const delta of chunks) stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
			stream.push({ type: "done", reason: "stop", message });
		})();
		return stream;
	});
	return requests;
}

/** A real agent loop may ask for tools before producing its answer. */
function serveTurns(answer: (context: Context) => AssistantMessage): Request[] {
	const requests: Request[] = [];
	registerCustomApi(API, (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		void (async () => {
			try {
				const payload = await options?.onPayload?.({ model: model.id }, model);
				requests.push({ model: model.id, context, payload });
				const message = answer(context);
				stream.push({ type: "start", partial: message });
				for (const [contentIndex, block] of message.content.entries()) {
					if (block.type === "text") {
						stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: message });
					} else if (block.type === "toolCall") {
						stream.push({ type: "toolcall_start", contentIndex, partial: message });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
					}
				}
				stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			} catch (error) {
				stream.push({
					type: "error",
					reason: "error",
					error: { ...createAssistantMessage(""), stopReason: "error", errorMessage: String(error) },
				});
			}
		})();
		return stream;
	});
	return requests;
}

function setup(modelRoles: Record<string, string>, tools: AgentTool[] = []) {
	const sessionModel = modelAt("session-model", "https://driver-ia.ub-banco-conversacional-pro.unicajasc.corp");
	const askModel = modelAt("ask-model", "https://driver-ia.ub-banco-conversacional-pro.unicajasc.corp");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("driver-ia", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/models.yml");
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([sessionModel, askModel]);
	const frames: Array<RpcAskSelectionDeltaFrame | RpcAskSelectionToolFrame> = [];
	const agent = new Agent({ initialState: { model: sessionModel, tools } });
	const sessionChangeCallbacks = new Set<() => void>();
	const controller = new RpcAskSelectionController(
		{
			agent,
			createSideAgent: options => new Agent(options),
			registerSessionChangeCallback: callback => {
				sessionChangeCallbacks.add(callback);
				return () => sessionChangeCallbacks.delete(callback);
			},
			model: sessionModel,
			thinkingLevel: undefined,
			settings: Settings.isolated({ modelRoles }),
			modelRegistry,
			sessionId: "session-1",
		},
		frame => frames.push(frame),
	);
	return { controller, frames, agent, changeSession: () => sessionChangeCallbacks.forEach(callback => callback()) };
}

describe("ask_selection", () => {
	afterEach(() => {
		clearCustomApis();
		vi.restoreAllMocks();
	});

	it("answers on the ask role with the excerpt and earlier turns, streams the text, and asks LiteLLM not to log it", async () => {
		const requests = serve(["Es una ", "función."]);
		const { controller, frames } = setup({ ask: "driver-ia/ask-model" });

		const result = await controller.ask({
			askId: "q2",
			selection: "debounce(fn, 200)",
			answer: "Usa debounce(fn, 200) para el buscador.",
			question: "¿Y qué devuelve?",
			history: [{ question: "¿Qué es esto?", answer: "Un helper de lodash." }],
		});

		expect(result).toEqual({ answer: "Es una función.", model: "driver-ia/ask-model" });
		expect(frames).toEqual([
			{ type: "ask_selection_delta", askId: "q2", delta: "Es una " },
			{ type: "ask_selection_delta", askId: "q2", delta: "función." },
		]);
		const [request] = requests;
		expect(request?.model).toBe("ask-model");
		expect(request?.payload).toEqual({ model: "ask-model", "no-log": true });
		const system = request?.context.systemPrompt?.join("\n") ?? "";
		expect(system).toContain("debounce(fn, 200)");
		expect(system).toContain("Usa debounce(fn, 200) para el buscador.");
		expect(request?.context.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		expect(request?.context.messages.at(-1)?.content).toEqual([{ type: "text", text: "¿Y qué devuelve?" }]);
	});

	it("falls back to the session model when the role is unset, and refuses a role that matches no model", async () => {
		const requests = serve(["ok"]);
		const request = { askId: "q1", selection: "x", question: "¿Qué es esto?" };

		expect((await setup({}).controller.ask(request)).model).toBe("driver-ia/session-model");
		expect(requests.map(entry => entry.model)).toEqual(["session-model"]);

		await expect(setup({ ask: "driver-ia/missing" }).controller.ask(request)).rejects.toThrow(
			"modelRoles.ask (driver-ia/missing) matches no available model",
		);
		expect(requests).toHaveLength(1);
	});

	it("uses local and discoverable tools with the session's live permissions, without changing its conversation", async () => {
		using dir = TempDir.createSync("@omp-ask-selection-");
		await Bun.write(dir.join("example.txt"), "local-file-evidence");
		let searchCalls = 0;
		const requests = serveTurns(context => {
			const results = context.messages.filter(message => message.role === "toolResult");
			if (results.length === 0) {
				return {
					...createAssistantMessage(""),
					stopReason: "toolUse",
					content: [
						{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "example.txt" } },
						{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "pwd" } },
						{
							type: "toolCall",
							id: "search-1",
							name: "write",
							arguments: { path: "xd://mcp__docs__search", content: "{}" },
						},
					],
				};
			}
			return createAssistantMessage(
				results
					.flatMap(message => message.content.filter(block => block.type === "text").map(block => block.text))
					.join("\n"),
			);
		});
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("driver-ia", "test-key");
		const model = modelAt("session-model", "https://driver-ia.ub-banco-conversacional-pro.unicajasc.corp");
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.join("agent"),
				model,
				modelRegistry,
				authStorage,
				sessionManager: SessionManager.inMemory(dir.path()),
				settings: Settings.isolated({ "tools.intentTracing": false, "secrets.enabled": false }),
				toolNames: ["read", "bash"],
				customTools: [
					{
						name: "mcp__docs__search",
						label: "Search documentation",
						description: "Search the documentation server",
						parameters: type({}),
						approval: "read",
						mcpServerName: "docs",
						mcpToolName: "search",
						async execute(_id: string, _args: unknown, onUpdate: AgentToolUpdateCallback | undefined) {
							searchCalls++;
							onUpdate?.({ content: [{ type: "text", text: "search-in-progress" }] });
							return { content: [{ type: "text" as const, text: "documentation-search-evidence" }] };
						},
					},
				],
				disableExtensionDiscovery: true,
				bindProcessState: false,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				cacheWarming: false,
			}));
			session.agent.appendMessage({ role: "user", content: "private-main-history", timestamp: Date.now() });
			const mainMessages = structuredClone(session.agent.state.messages);
			const frames: Array<RpcAskSelectionDeltaFrame | RpcAskSelectionToolFrame> = [];
			const controller = new RpcAskSelectionController(session, frame => frames.push(frame));
			const result = await controller.ask({
				askId: "local-tools",
				selection: "example.txt",
				question: "Read this file and check the working directory.",
			});

			expect(result.answer).toContain("local-file-evidence");
			expect(result.answer).toContain(dir.path());
			expect(result.answer).toContain("documentation-search-evidence");
			expect(searchCalls).toBe(1);
			expect(requests).toHaveLength(2);
			expect(
				requests.some(request => JSON.stringify(request.context.messages).includes("private-main-history")),
			).toBe(false);
			expect(requests.map(request => request.payload)).toEqual([
				{ model: "session-model", "no-log": true },
				{ model: "session-model", "no-log": true },
			]);
			expect(session.agent.state.messages).toEqual(mainMessages);
			const searchFrames = frames.filter(
				(frame): frame is RpcAskSelectionToolFrame =>
					frame.type === "ask_selection_tool" && frame.event.toolCallId === "search-1",
			);
			expect(searchFrames.map(frame => ({ askId: frame.askId, type: frame.event.type }))).toEqual([
				{ askId: "local-tools", type: "tool_execution_start" },
				{ askId: "local-tools", type: "tool_execution_update" },
				{ askId: "local-tools", type: "tool_execution_end" },
			]);
			expect(searchFrames[0]?.event).toMatchObject({
				toolName: "write",
				args: { path: "xd://mcp__docs__search", content: "{}" },
			});
			expect(searchFrames[1]?.event).toMatchObject({
				partialResult: { content: [{ type: "text", text: "search-in-progress" }] },
			});
			expect(searchFrames[2]?.event).toMatchObject({
				isError: false,
				result: { content: [{ type: "text", text: "documentation-search-evidence" }] },
			});

			cfgToolsApproval.set(session.settings, { mcp__docs__search: "deny" });
			const denied = await controller.ask({
				askId: "denied-search",
				selection: "example.txt",
				question: "Check again.",
			});
			expect(denied.answer).toContain("blocked by user policy");
			expect(denied.answer).not.toContain("documentation-search-evidence");
			expect(searchCalls).toBe(1);
			expect(session.agent.state.messages).toEqual(mainMessages);
			expect(
				frames.findLast(frame => frame.type === "ask_selection_tool" && frame.event.toolCallId === "search-1"),
			).toMatchObject({
				askId: "denied-search",
				event: { type: "tool_execution_end", isError: true },
			});
		} finally {
			await session?.dispose();
			authStorage.close();
		}
	});

	it.each(["cancel", "session-change"])("stops a running tool on %s", async action => {
		const started = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait_for_cancel",
			intent: "omit",
			label: "Wait",
			description: "Wait for cancellation",
			parameters: type({}),
			async execute(_id, _args, signal) {
				const cancelled = Promise.withResolvers<void>();
				const onAbort = () => cancelled.resolve();
				signal?.addEventListener("abort", onAbort, { once: true });
				started.resolve();
				try {
					if (!signal?.aborted) await cancelled.promise;
					stopped.resolve();
					signal?.throwIfAborted();
					return { content: [] };
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			},
		};
		serveTurns(context => {
			const result = context.messages.find(message => message.role === "toolResult");
			if (result) throw new Error(JSON.stringify(result));
			return {
				...createAssistantMessage(""),
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "wait-1", name: tool.name, arguments: {} }],
			};
		});
		const { controller, agent, changeSession } = setup({}, [tool]);
		const result = controller.ask({ askId: "cancel-me", selection: "x", question: "wait" });
		const settled = result.catch((error: unknown) => error);
		await Promise.race([started.promise, settled]);
		if (action === "cancel") expect(controller.cancel("cancel-me")).toBe(true);
		else changeSession();
		await stopped.promise;
		expect(await settled).toMatchObject({ message: "Cancelled" });
		expect(controller.cancel("cancel-me")).toBe(false);
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.messages).toEqual([]);
	});
});
