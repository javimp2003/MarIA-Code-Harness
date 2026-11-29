/** The prompt that asks MarIA Code to update itself (update-prompt.md) from the popup that announces a newer release. */
import { compile } from "@oh-my-pi/pi-utils/prompt";
import template from "./update-prompt.md" with { type: "text" };
import type { ReleaseInfo } from "./update-check";

const render = compile(template.replace(/\n+$/, ""));

export function updatePrompt(release: ReleaseInfo): string {
	return render({ releaseUrl: release.url });
}
