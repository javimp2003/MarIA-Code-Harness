import type { WelcomePresentation } from "@oh-my-pi/pi-tui/prompt/welcome";

export const MARIA_HELP_COMMAND = "ayuda";
export const MARIA_TEAM_COMMAND = "equipo";
export const MARIA_SESSIONS_COMMAND = "sesiones";
export const MARIA_DARK_THEME = "maria-nocturna";
export const MARIA_LIGHT_THEME = "maria-clara";

export const MARIA_WELCOME: WelcomePresentation = {
	title: "MarIA Code",
	instruction: "Escribe un mensaje para empezar.",
	actions: [
		{ command: `/${MARIA_HELP_COMMAND}`, label: "Acciones" },
		{ command: `/${MARIA_SESSIONS_COMMAND}`, label: "Sesiones" },
		{ command: `/${MARIA_TEAM_COMMAND}`, label: "Agentes" },
	],
};
