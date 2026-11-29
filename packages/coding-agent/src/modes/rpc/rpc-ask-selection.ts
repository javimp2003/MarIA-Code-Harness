/**
 * "Ask something" about text selected in an answer: the `ask_selection` and
 * `ask_selection_cancel` commands plus the `ask_selection_delta` frames.
 *
 * A small chat beside the session: the excerpt (and the answer it comes from)
 * plus the questions asked so far go to the `ask` model role — the session's
 * model when unset — with the session's instructions and enabled tools, but
 * its own history. Nothing is recorded in the session, and each request to
 * Unicaja's LiteLLM gateway carries `"no-log": true`.
 */
import type { AssistantMessage, Message, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import {
	type ConfiguredThinkingLevel,
	concreteThinkingLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import { logger, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import { getModelMatchPreferences, resolveModelRoleValue } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import askSelectionPrompt from "../../prompts/system/ask-selection.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import { noLogPayload } from "../../utils/litellm-no-log";
import type { RpcAskSelectionDeltaFrame, RpcAskSelectionToolFrame, RpcAskSelectionTurn } from "./rpc-types";

export interface AskSelectionRequest {
	/** Client-chosen id of this question; its deltas and cancellation use it. */
	askId: string;
	/** The selected excerpt. */
	selection: string;
	/** The whole answer the excerpt was selected in. */
	answer?: string;
	question: string;
	/** Earlier questions about the same excerpt, oldest first. */
	history?: readonly RpcAskSelectionTurn[];
}

export interface AskSelectionResult {
	answer: string;
	/** `provider/id` of the model that answered. */
	model: string;
}

/**
 * The model "Ask something" runs on: the `ask` model role (`modelRoles.ask`,
 * with an optional `:level` thinking suffix) resolved against `availableModels`;
 * undefined when the role is unset. A role that matches no available model throws.
 */
export function resolveAskSelectionModel(
	settings: Settings,
	availableModels: Model[],
): { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	const selector = settings.getModelRole("ask")?.trim();
	if (!selector) return undefined;
	const resolved = resolveModelRoleValue(selector, availableModels, {
		settings,
		matchPreferences: getModelMatchPreferences(settings),
	});
	if (!resolved.model) throw new Error(`modelRoles.ask (${selector}) matches no available model`);
	return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
}

type AskSession = Pick<
	AgentSession,
	| "model"
	| "thinkingLevel"
	| "settings"
	| "modelRegistry"
	| "sessionId"
	| "agent"
	| "createSideAgent"
	| "registerSessionChangeCallback"
>;

export class RpcAskSelectionController {
	readonly #session: AskSession;
	readonly #output: (frame: RpcAskSelectionDeltaFrame | RpcAskSelectionToolFrame) => void;
	readonly #running = new Map<string, AbortController>();

	constructor(session: AskSession, output: (frame: RpcAskSelectionDeltaFrame | RpcAskSelectionToolFrame) => void) {
		this.#session = session;
		this.#output = output;
	}

	/** Answer one question, streaming its text as `ask_selection_delta` frames; resolves once it is complete. */
	async ask(request: AskSelectionRequest): Promise<AskSelectionResult> {
		const { askId } = request;
		if (typeof askId !== "string" || !askId) throw new Error("ask_selection requires an askId");
		const selection = typeof request.selection === "string" ? request.selection.trim() : "";
		const question = typeof request.question === "string" ? request.question.trim() : "";
		if (!selection || !question) throw new Error("ask_selection requires a selection and a question");
		if (this.#running.has(askId)) throw new Error(`Question ${askId} is already running`);

		const session = this.#session;
		const role = resolveAskSelectionModel(session.settings, session.modelRegistry.getAvailable());
		const model = role?.model ?? session.model;
		if (!model) throw new Error("No model available: set modelRoles.ask or pick a model for the chat");
		const level = resolveThinkingLevelForModel(
			model,
			concreteThinkingLevel(role?.thinkingLevel) ?? session.thinkingLevel,
		);

		const history: Message[] = [];
		for (const turn of request.history ?? []) {
			history.push({ role: "user", content: turn.question, timestamp: Date.now() });
			history.push(answerMessage(model, turn.answer));
		}
		const abort = new AbortController();
		const providerSessionState = new Map<string, ProviderSessionState>();
		const parentSessionId = session.sessionId;
		const sideSessionId = `${parentSessionId}:ask-selection:${Snowflake.next()}`;
		const agent = session.createSideAgent({
			initialState: {
				systemPrompt: [
					...session.agent.state.systemPrompt,
					prompt.render(askSelectionPrompt, { selection, answer: request.answer?.trim() || undefined }),
				],
				model,
				thinkingLevel: toReasoningEffort(level),
				disableReasoning: shouldDisableReasoning(level),
				tools: [...session.agent.state.tools],
				messages: history,
			},
			sessionId: sideSessionId,
			providerSessionState,
			getApiKey: requestModel => session.modelRegistry.resolver(requestModel, parentSessionId),
			onPayload: (payload, requestModel) => noLogPayload(payload, requestModel),
		});
		agent.setMetadataResolver(provider => session.agent.metadataForProvider(provider));
		let text = "";
		const unsubscribe = agent.subscribe(event => {
			if (
				event.type === "tool_execution_start" ||
				event.type === "tool_execution_update" ||
				event.type === "tool_execution_end"
			) {
				this.#output({ type: "ask_selection_tool", askId, event });
				return;
			}
			if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
			const { delta } = event.assistantMessageEvent;
			text += delta;
			this.#output({ type: "ask_selection_delta", askId, delta });
		});
		const cancel = () => agent.abort();
		abort.signal.addEventListener("abort", cancel, { once: true });
		this.#running.set(askId, abort);
		const unregisterSessionChange = session.registerSessionChangeCallback(() => abort.abort());
		try {
			await agent.prompt(question);
			if (abort.signal.aborted) throw new Error("Cancelled");
			if (agent.state.error) throw new Error(agent.state.error);
			const last = agent.state.messages.at(-1);
			if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
				throw new Error(last.errorMessage || "The model returned an error");
			}
			return { answer: text.trim(), model: `${model.provider}/${model.id}` };
		} finally {
			unregisterSessionChange();
			agent.abort();
			unsubscribe();
			abort.signal.removeEventListener("abort", cancel);
			this.#running.delete(askId);
			for (const [providerKey, state] of providerSessionState) {
				try {
					state.close();
				} catch (error) {
					logger.warn("Failed to close ask-selection provider state", { providerKey, error: String(error) });
				}
			}
			providerSessionState.clear();
		}
	}

	/** Stop question `askId`; false when it is not running. */
	cancel(askId: string): boolean {
		const abort = this.#running.get(askId);
		if (!abort) return false;
		abort.abort();
		return true;
	}

	/** Stop every running question (the process is going away). */
	cancelAll(): void {
		for (const abort of this.#running.values()) abort.abort();
	}
}

/** An earlier answer replayed as context: visible text only, no billed usage. */
function answerMessage(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}
