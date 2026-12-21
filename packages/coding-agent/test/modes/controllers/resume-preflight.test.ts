import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as SessionSelector from "@oh-my-pi/pi-tui/overlays/session-selector";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { getEditorTheme, initTheme } from "@oh-my-pi/pi-tui/theme";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

type ResumeSwitchOptions = {
	onCwdChange?: (newCwd: string, previousCwd: string) => Promise<boolean>;
};

function createResumeContext(
	opts: { flushFails?: boolean; sourceCwd?: string; previousSessionFile?: string; busy?: boolean } = {},
) {
	const sourceCwd = opts.sourceCwd ?? "/tmp/source-project";
	const state = { cwd: sourceCwd, sessionFile: opts.previousSessionFile };
	const switchSession = vi.fn(async (_sessionPath: string, _options?: ResumeSwitchOptions) => true);
	const applyCwdChange = vi.fn(async () => true);
	const moveTo = vi.fn(async (cwd: string) => {
		state.cwd = cwd;
	});
	const editor = new CustomEditor(getEditorTheme());
	const saveDraft = vi.fn(async (_text: string) => {});
	const consumeDraft = vi.fn(async (): Promise<string | null> => null);
	let selector: SessionSelector.SessionSelectorComponent | undefined;
	const hide = vi.fn();
	const setFocus = vi.fn();
	const flush = vi.fn(async () => {
		if (opts.flushFails) throw new Error("disk full");
	});
	const ctx = {
		session: { switchSession, isBusyForSessionSwitch: opts.busy ?? false },
		sessionManager: {
			getCwd: () => state.cwd,
			getSessionDir: () => "/tmp",
			getSessionFile: () => state.sessionFile,
			getSessionId: () => state.sessionFile ?? "memory",
			saveDraft,
			consumeDraft,
			moveTo,
		},
		settings: { flush },
		prepareSessionSwitch: vi.fn(async () => {}),
		resetObserverRegistry: vi.fn(),
		clearTransientSessionUi: vi.fn(),
		applyCwdChange,
		updateEditorBorderColor: vi.fn(),
		renderInitialMessages: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		statusLine: { invalidate: vi.fn(), resetActiveTime: vi.fn() },
		ui: {
			requestRender: vi.fn(),
			setFocus,
			terminal: { rows: 24 },
			showOverlay: vi.fn((component: unknown) => {
				selector = component as SessionSelector.SessionSelectorComponent;
				return { hide, setHidden: vi.fn(), isHidden: () => false };
			}),
		},
		editor,
		editorContainer: { children: [editor], clear: vi.fn(), addChild: vi.fn() },
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		switchSession,
		applyCwdChange,
		moveTo,
		state,
		editor,
		hide,
		setFocus,
		flush,
		saveDraft,
		consumeDraft,
		getSelector: () => selector,
	};
}

describe("SelectorController.handleResumeSession preflight flush", () => {
	it("keeps running work and the current draft when a different session is selected", async () => {
		const { ctx, switchSession, saveDraft, editor } = createResumeContext({
			previousSessionFile: "/tmp/current.jsonl",
			busy: true,
		});
		const controller = new SelectorController(ctx);
		editor.setText("DRAFT_WHILE_WORKING");

		expect(await controller.handleResumeSession("/tmp/different.jsonl")).toBe(false);
		expect(ctx.showWarning).toHaveBeenCalled();
		expect(ctx.prepareSessionSwitch).not.toHaveBeenCalled();
		expect(switchSession).not.toHaveBeenCalled();
		expect(saveDraft).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("DRAFT_WHILE_WORKING");
	});

	it("aborts resume and returns false when flush fails, leaving session untouched", async () => {
		const { ctx, switchSession, applyCwdChange } = createResumeContext({ flushFails: true });
		const controller = new SelectorController(ctx);

		const result = await controller.handleResumeSession("/tmp/some-session.jsonl");

		expect(result).toBe(false);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		expect(ctx.prepareSessionSwitch).not.toHaveBeenCalled();
		expect(ctx.resetObserverRegistry).not.toHaveBeenCalled();
		expect(ctx.clearTransientSessionUi).not.toHaveBeenCalled();
		expect(switchSession).not.toHaveBeenCalled();
		expect(applyCwdChange).not.toHaveBeenCalled();
		expect(ctx.showStatus).not.toHaveBeenCalled();
	});

	it("proceeds and returns true when flush succeeds", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-preflight-"));
		try {
			const { ctx, switchSession, applyCwdChange, state } = createResumeContext({ sourceCwd: tmpDir });
			const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-target-"));
			switchSession.mockImplementation(async (_sessionPath, options) => {
				state.cwd = targetCwd;
				return options?.onCwdChange ? options.onCwdChange(targetCwd, tmpDir) : true;
			});
			const controller = new SelectorController(ctx);

			const result = await controller.handleResumeSession("/tmp/some-session.jsonl");

			expect(result).toBe(true);
			expect(ctx.settings.flush).toHaveBeenCalled();
			expect(ctx.clearTransientSessionUi).toHaveBeenCalled();
			expect(switchSession).toHaveBeenCalledWith(
				"/tmp/some-session.jsonl",
				expect.objectContaining({ onCwdChange: expect.any(Function) }),
			);
			expect(applyCwdChange).toHaveBeenCalledWith(targetCwd);
			expect(ctx.showError).not.toHaveBeenCalled();
			expect(ctx.showStatus).toHaveBeenCalled();

			await fs.rm(targetCwd, { recursive: true, force: true });
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("restores an in-memory source when cwd application fails", async () => {
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-memory-source-"));
		const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-memory-target-"));
		try {
			const { ctx, switchSession, applyCwdChange, moveTo, state } = createResumeContext({ sourceCwd });
			applyCwdChange.mockResolvedValue(false);
			switchSession.mockImplementation(async (_sessionPath, options) => {
				state.cwd = targetCwd;
				const applied = options?.onCwdChange ? await options.onCwdChange(targetCwd, sourceCwd) : true;
				if (!applied) state.cwd = sourceCwd;
				return applied;
			});
			const controller = new SelectorController(ctx);

			const result = await controller.handleResumeSession("/tmp/memory-session.jsonl");

			expect(result).toBe(false);
			expect(state.cwd).toBe(sourceCwd);
			expect(moveTo).not.toHaveBeenCalled();
			expect(ctx.clearTransientSessionUi).not.toHaveBeenCalled();
			expect(ctx.showStatus).not.toHaveBeenCalled();
		} finally {
			await fs.rm(sourceCwd, { recursive: true, force: true });
			await fs.rm(targetCwd, { recursive: true, force: true });
		}
	});

	it("does not retry a cancelled rollback switch", async () => {
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-cancel-source-"));
		const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-cancel-target-"));
		try {
			const { ctx, switchSession, applyCwdChange, moveTo, state } = createResumeContext({
				sourceCwd,
				previousSessionFile: "/tmp/source-session.jsonl",
			});
			applyCwdChange.mockResolvedValue(false);
			switchSession.mockImplementation(async (sessionPath, options) => {
				if (sessionPath === "/tmp/source-session.jsonl") return false;
				state.cwd = targetCwd;
				const applied = options?.onCwdChange ? await options.onCwdChange(targetCwd, sourceCwd) : true;
				if (!applied) state.cwd = sourceCwd;
				return applied;
			});
			const controller = new SelectorController(ctx);

			const result = await controller.handleResumeSession("/tmp/target-session.jsonl");

			expect(result).toBe(false);
			expect(switchSession).toHaveBeenCalledTimes(1);
			expect(moveTo).not.toHaveBeenCalled();
			expect(state.cwd).toBe(sourceCwd);
		} finally {
			await fs.rm(sourceCwd, { recursive: true, force: true });
			await fs.rm(targetCwd, { recursive: true, force: true });
		}
	});

	it("skips flush when settingsFlushed option is true", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-preflight-skip-"));
		try {
			const { ctx, switchSession, state } = createResumeContext({ sourceCwd: tmpDir });
			const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-target-skip-"));
			switchSession.mockImplementation(async (_sessionPath, options) => {
				state.cwd = targetCwd;
				return options?.onCwdChange ? options.onCwdChange(targetCwd, tmpDir) : true;
			});
			const controller = new SelectorController(ctx);

			const result = await controller.handleResumeSession("/tmp/some-session.jsonl", { settingsFlushed: true });

			expect(result).toBe(true);
			expect(ctx.settings.flush).not.toHaveBeenCalled();
			expect(switchSession).toHaveBeenCalled();
			await fs.rm(targetCwd, { recursive: true, force: true });
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("persists draft text under its own session and restores images only when returning to it", async () => {
		const source = path.join(os.tmpdir(), "draft-source.jsonl");
		const target = path.join(os.tmpdir(), "draft-target.jsonl");
		const { ctx, editor, state, switchSession, saveDraft, consumeDraft } = createResumeContext({
			previousSessionFile: source,
		});
		const drafts = new Map([[target, "Target draft"]]);
		saveDraft.mockImplementation(async text => {
			drafts.set(state.sessionFile!, text);
		});
		consumeDraft.mockImplementation(async () => {
			const draft = drafts.get(state.sessionFile!) ?? null;
			drafts.delete(state.sessionFile!);
			return draft;
		});
		switchSession.mockImplementation(async file => {
			state.sessionFile = file;
			return true;
		});
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;
		editor.setDraft("Source draft [Image #1]", [image]);
		editor.insertTextAttachment("pasted content");
		const sourceText = editor.getExpandedText();
		expect(sourceText).toContain("pasted content");
		const controller = new SelectorController(ctx);

		expect(await controller.handleResumeSession(target)).toBe(true);
		expect(drafts.get(source)).toBe(sourceText);
		expect(editor.getText()).toBe("Target draft");
		expect(editor.pendingImages).toEqual([]);

		expect(await controller.handleResumeSession(source)).toBe(true);
		expect(editor.getExpandedText()).toBe(sourceText);
		expect(editor.pendingImages).toEqual([image]);
		expect(drafts.get(target)).toBe("Target draft");
	});

	it("restores the original draft and attachments when the switch is cancelled", async () => {
		const { ctx, editor, switchSession, saveDraft, consumeDraft } = createResumeContext({
			previousSessionFile: path.join(os.tmpdir(), "cancel-draft-source.jsonl"),
		});
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;
		editor.setDraft("Keep this [Image #1]", [image]);
		switchSession.mockResolvedValue(false);

		expect(
			await new SelectorController(ctx).handleResumeSession(path.join(os.tmpdir(), "cancel-draft-target.jsonl")),
		).toBe(false);
		expect(editor.getExpandedText()).toBe("Keep this [Image #1]");
		expect(editor.pendingImages).toEqual([image]);
		expect(saveDraft.mock.calls).toEqual([["Keep this [Image #1]"], [""]]);
		expect(consumeDraft).not.toHaveBeenCalled();
	});

	it("keeps new edits with the source session if the draft changes while saving", async () => {
		const { ctx, editor, switchSession, saveDraft } = createResumeContext({
			previousSessionFile: path.join(os.tmpdir(), "edited-draft-source.jsonl"),
		});
		const saving = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		saveDraft.mockImplementationOnce(async () => {
			saving.resolve();
			await written.promise;
		});
		editor.setText("Unsent draft");
		const resume = new SelectorController(ctx).handleResumeSession(
			path.join(os.tmpdir(), "edited-draft-target.jsonl"),
		);
		await saving.promise;
		editor.insertText(" with new edits");
		written.resolve();

		expect(await resume).toBe(false);
		expect(switchSession).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("Unsent draft with new edits");
	});

	it("closes the picker without reloading the session already open here", async () => {
		const sessionPath = path.join(os.tmpdir(), "active-picker-session.jsonl");
		const session: SessionInfo = {
			path: sessionPath,
			id: "active-picker-session",
			cwd: os.tmpdir(),
			created: new Date("2026-01-01T00:00:00Z"),
			modified: new Date("2026-01-01T00:00:00Z"),
			messageCount: 1,
			size: 1,
			firstMessage: "Active session",
			allMessagesText: "Active session",
		};
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue([session]);
		const { ctx, switchSession, editor, hide, setFocus, flush, getSelector } = createResumeContext({
			previousSessionFile: sessionPath,
		});
		const closed = Promise.withResolvers<void>();
		hide.mockImplementation(() => closed.resolve());
		await new SelectorController(ctx).showSessionSelector();
		const selector = getSelector();
		expect(selector).toBeDefined();
		selector!.handleInput("\n");
		await closed.promise;

		expect(flush).not.toHaveBeenCalled();
		expect(ctx.prepareSessionSwitch).not.toHaveBeenCalled();
		expect(switchSession).not.toHaveBeenCalled();
		expect(setFocus).toHaveBeenLastCalledWith(editor);
	});

	it("only opens one picker when the shortcut is repeated while sessions are loading", async () => {
		const loading = Promise.withResolvers<SessionInfo[]>();
		const list = vi.spyOn(SessionManager, "listForPicker").mockReturnValue(loading.promise);
		const { ctx } = createResumeContext();
		const controller = new SelectorController(ctx);
		const first = controller.showSessionSelector();
		const second = controller.showSessionSelector();
		loading.resolve([]);
		await Promise.all([first, second]);

		expect(list).toHaveBeenCalledTimes(1);
		expect(ctx.ui.showOverlay).toHaveBeenCalledTimes(1);
	});

	it("keeps the selector open and unlocked for retry when the settings flush fails", async () => {
		const session: SessionInfo = {
			path: "/tmp/canceled-picker-resume.jsonl",
			id: "canceled-picker-resume",
			cwd: "/tmp",
			title: "Canceled picker resume",
			created: new Date("2026-01-01T00:00:00Z"),
			modified: new Date("2026-01-02T00:00:00Z"),
			messageCount: 1,
			size: 1,
			firstMessage: "first",
			allMessagesText: "first",
		};
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue([session]);
		const OriginalSelector = SessionSelector.SessionSelectorComponent;
		const selectionPromises: Promise<void>[] = [];
		vi.spyOn(SessionSelector, "SessionSelectorComponent").mockImplementation(
			((
				sessions: SessionInfo[],
				onSelect: (session: SessionInfo) => void,
				onCancel: () => void,
				onExit: () => void,
				options: SessionSelector.SessionSelectorOptions<SessionInfo>,
			) =>
				new OriginalSelector<SessionInfo>(
					sessions,
					selected => {
						selectionPromises.push(onSelect(selected) as unknown as Promise<void>);
					},
					onCancel,
					onExit,
					options,
				)) as never,
		);
		const { ctx, switchSession, editor, hide, setFocus, flush, getSelector } = createResumeContext();
		flush.mockRejectedValueOnce(new Error("disk full"));
		const controller = new SelectorController(ctx);
		await controller.showSessionSelector();
		const selector = getSelector();
		expect(selector).toBeDefined();

		selector!.handleInput("\n");
		expect(selectionPromises).toHaveLength(1);
		await selectionPromises[0];

		expect(hide).not.toHaveBeenCalled();
		expect(setFocus).not.toHaveBeenCalledWith(editor);
		expect(switchSession).not.toHaveBeenCalled();

		selector!.handleInput("\n");
		expect(selectionPromises).toHaveLength(2);
		await selectionPromises[1];
		expect(switchSession).toHaveBeenCalledTimes(1);
		expect(hide).toHaveBeenCalledTimes(1);
	});

	it("closes the selector and restores editor focus when switching rejects after preflight", async () => {
		const session: SessionInfo = {
			path: "/tmp/rejected-resume.jsonl",
			id: "rejected-resume",
			cwd: "/tmp",
			title: "Rejected resume",
			created: new Date("2026-01-01T00:00:00Z"),
			modified: new Date("2026-01-02T00:00:00Z"),
			messageCount: 1,
			size: 1,
			firstMessage: "first",
			allMessagesText: "first",
		};
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue([session]);
		const OriginalSelector = SessionSelector.SessionSelectorComponent;
		let selectionPromise: Promise<void> | undefined;
		vi.spyOn(SessionSelector, "SessionSelectorComponent").mockImplementation(
			((
				sessions: SessionInfo[],
				onSelect: (session: SessionInfo) => void,
				onCancel: () => void,
				onExit: () => void,
				options: SessionSelector.SessionSelectorOptions<SessionInfo>,
			) =>
				new OriginalSelector<SessionInfo>(
					sessions,
					selected => {
						selectionPromise = onSelect(selected) as unknown as Promise<void>;
					},
					onCancel,
					onExit,
					options,
				)) as never,
		);
		const { ctx, switchSession, editor, hide, setFocus, getSelector } = createResumeContext();
		const switchError = new Error("switch failed");
		switchSession.mockRejectedValue(switchError);
		const controller = new SelectorController(ctx);
		await controller.showSessionSelector();
		const selector = getSelector();
		expect(selector).toBeDefined();

		selector!.handleInput("\n");
		expect(selectionPromise).toBeDefined();
		await selectionPromise;

		expect(ctx.showError).toHaveBeenCalledWith("switch failed");
		expect(ctx.settings.flush).toHaveBeenCalledTimes(1);
		expect(switchSession).toHaveBeenCalledWith(
			session.path,
			expect.objectContaining({ onCwdChange: expect.any(Function) }),
		);
		expect(hide).toHaveBeenCalledTimes(1);
		expect(setFocus).toHaveBeenLastCalledWith(editor);
	});
});
