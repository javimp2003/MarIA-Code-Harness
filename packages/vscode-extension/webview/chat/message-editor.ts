/**
 * Inline editor for a sent prompt: replaces the user bubble with a textarea and
 * Cancel / Send. Sending hands the text to the transcript and waits: the
 * conversation reloading removes the editor, and `reopen()` (the host did not
 * resend) makes it editable again.
 */
import { button, h } from "../dom";
import { expandDraftMentions, updateDraftMentions, type DraftMention } from "./draft-mentions";
import type { AvailableSlashCommand, ChatRequest } from "../../src/protocol";
import { GhostText } from "./ghost-text";

export class MessageEditor {
	readonly #message: HTMLElement;
	readonly #editor: HTMLElement;
	readonly #input: HTMLTextAreaElement;
	readonly #ghost: GhostText;
	readonly #send: HTMLButtonElement;
	readonly #cancel: HTMLButtonElement;
	readonly #popup = h("div", { className: "slash-popup message-editor-popup", role: "listbox", hidden: true });
	readonly #reply: HTMLButtonElement | undefined;
	readonly #quote: HTMLElement | null;
	#replyEnabled: boolean;
	#sending = false;
	#mentions: DraftMention[];
	#previous: string;
	#commands: AvailableSlashCommand[] = [];
	#matches: AvailableSlashCommand[] = [];
	#selected = 0;

	/**
	 * @param message the `.msg.user` element; its children are hidden while editing
	 * @param onSend called with the new text and whether to retain its quoted reply; `onClose` when it closes without sending
	 */
	constructor(
		message: HTMLElement,
		text: string,
		private readonly onSend: (text: string, reply: boolean) => void,
		private readonly onClose: () => void,
		mentions: DraftMention[] = [],
		reply = false,
		post: (request: ChatRequest) => void,
	) {
		this.#replyEnabled = reply;
		this.#mentions = mentions;
		this.#previous = text;
		this.#message = message;
		this.#input = h("textarea", {
			className: "message-editor-input",
			rows: 1,
			value: text,
			ariaLabel: "Edit message",
		});
		this.#ghost = new GhostText(this.#input, post);
		this.#cancel = button("Cancel", "secondary-button", () => this.close());
		this.#send = button("Send", "primary-button", () => this.#submit());
		// The reply excerpt and images go along unchanged; keep them visible while editing.
		this.#quote = message.querySelector<HTMLElement>(".bubble-quote")?.cloneNode(true) as HTMLElement | null;
		this.#reply = this.#quote
			? button(reply ? "Quitar Reply" : "Mantener Reply", "secondary-button", () => {
					this.#replyEnabled = !this.#replyEnabled;
					this.#renderReply();
				})
			: undefined;
		const thumbs = message.querySelector(".thumbs")?.cloneNode(true) ?? null;
		this.#editor = h(
			"div",
			{ className: "message-editor" },
			this.#popup,
			this.#quote,
			this.#ghost.element,
			thumbs,
			h("div", { className: "message-editor-actions" }, this.#reply, this.#cancel, this.#send),
		);
		this.#input.addEventListener("input", () => {
			this.#mentions = updateDraftMentions(this.#previous, this.#input.value, this.#mentions);
			this.#previous = this.#input.value;
			this.#refresh();
			this.#ghost.onInput();
			this.#updatePopup();
		});
		this.#input.addEventListener("keydown", event => {
			if (event.isComposing || event.keyCode === 229) return;
			if (this.#ghost.accept(event)) return;
			if (!this.#popup.hidden) {
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					this.#selected =
						(this.#selected + (event.key === "ArrowDown" ? 1 : this.#matches.length - 1)) % this.#matches.length;
					this.#renderPopup();
					return;
				}
				if (event.key === "Tab" || event.key === "Enter") {
					event.preventDefault();
					this.#complete(this.#matches[this.#selected]);
					return;
				}
				if (event.key === "Escape") {
					event.preventDefault();
					this.#popup.hidden = true;
					return;
				}
			}
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				this.#submit();
			} else if (event.key === "Escape") {
				event.preventDefault();
				this.close();
			}
		});
		this.#input.addEventListener("click", () => this.#updatePopup());
		this.#input.addEventListener("keyup", event => {
			if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) this.#updatePopup();
		});
		this.#popup.addEventListener("mousedown", event => event.preventDefault());
		message.classList.add("editing");
		message.append(this.#editor);
		this.#renderReply();
		this.#refresh();
		this.#input.focus();
		this.#input.setSelectionRange(text.length, text.length);
	}

	setCommands(commands: AvailableSlashCommand[]): void {
		this.#commands = commands;
		this.#updatePopup();
	}

	wordPrediction(requestId: number, suffix: string | null): void {
		this.#ghost.onPrediction(requestId, suffix);
	}

	/** The host did not resend (declined, vetoed, or failed): editable again. */
	reopen(): void {
		this.#sending = false;
		this.#refresh();
		this.#input.focus();
	}

	/** Leave edit mode and show the original bubble again. */
	close(): void {
		if (this.#sending) return;
		this.#editor.remove();
		this.#message.classList.remove("editing");
		this.onClose();
	}

	#submit(): void {
		const text = this.#input.value;
		if (this.#sending || !this.#canSend()) return;
		this.#sending = true;
		this.#refresh();
		this.onSend(expandDraftMentions(text, this.#mentions), this.#replyEnabled);
	}

	#renderReply(): void {
		if (this.#quote) this.#quote.hidden = !this.#replyEnabled;
		if (this.#reply) this.#reply.textContent = this.#replyEnabled ? "Quitar Reply" : "Mantener Reply";
	}

	#canSend(): boolean {
		return this.#input.value.trim() !== "" || this.#editor.querySelector(".thumbs") !== null;
	}

	#updatePopup(): void {
		const before = this.#input.value.slice(0, this.#input.selectionStart);
		const token = /(?:^|\s)(\/[^\s/]*)$/.exec(before)?.[1];
		if (!token) {
			this.#popup.hidden = true;
			return;
		}
		const query = token.slice(1).toLowerCase();
		this.#matches = this.#commands
			.filter(
				command =>
					command.name.toLowerCase().includes(query) ||
					command.aliases?.some(alias => alias.toLowerCase().includes(query)),
			)
			.slice(0, 50);
		this.#selected = 0;
		this.#popup.hidden = this.#matches.length === 0;
		this.#renderPopup();
	}

	#renderPopup(): void {
		if (this.#popup.hidden) return;
		this.#popup.replaceChildren(
			...this.#matches.map((command, index) => {
				const option = h(
					"button",
					{
						type: "button",
						className: "slash-item",
						role: "option",
						ariaSelected: String(index === this.#selected),
					},
					h("span", { className: "slash-name" }, `/${command.name}`),
					h("span", { className: "slash-desc" }, command.description ?? ""),
				);
				option.addEventListener("mousedown", event => event.preventDefault());
				option.addEventListener("click", () => this.#complete(command));
				return option;
			}),
		);
	}

	#complete(command: AvailableSlashCommand | undefined): void {
		if (!command) return;
		const before = this.#input.value.slice(0, this.#input.selectionStart);
		const match = /(?:^|\s)(\/[^\s/]*)$/.exec(before);
		if (!match) return;
		const start = before.length - match[1].length;
		this.#input.setRangeText(`/${command.name} `, start, this.#input.selectionStart, "end");
		this.#mentions = updateDraftMentions(this.#previous, this.#input.value, this.#mentions);
		this.#previous = this.#input.value;
		this.#popup.hidden = true;
		this.#refresh();
	}

	#refresh(): void {
		this.#input.style.height = "auto";
		this.#input.style.height = `${this.#input.scrollHeight}px`;
		this.#input.disabled = this.#sending;
		this.#cancel.disabled = this.#sending;
		this.#send.disabled = this.#sending || !this.#canSend();
		this.#send.textContent = this.#sending ? "Sending…" : "Send";
		this.#ghost.setEnabled(!this.#sending);
	}
}
