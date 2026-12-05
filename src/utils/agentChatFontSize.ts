/** The agent chat's reply text size; the rest of the transcript scales with it (AgentPanel.css `--chat-scale`). */
export const AGENT_CHAT_FONT_SIZE_DEFAULT = 14;
export const AGENT_CHAT_FONT_SIZE_MIN = 11;
export const AGENT_CHAT_FONT_SIZE_MAX = 22;

export function clampAgentChatFontSize(value: number): number {
    return Number.isFinite(value)
        ? Math.min(AGENT_CHAT_FONT_SIZE_MAX, Math.max(AGENT_CHAT_FONT_SIZE_MIN, Math.round(value)))
        : AGENT_CHAT_FONT_SIZE_DEFAULT;
}
