import type { AgentTool } from "@earendil-works/pi-agent-core";

/** ap_question with one question put in `ask`, as the first call of a sitting. */
export function asking(tools: Record<string, AgentTool<any>>, kind: "mcq" | "released" | "written") {
	const tool = tools.ap_question!;
	return {
		executionMode: tool.executionMode,
		execute: (toolCallId: string, input: unknown) => tool.execute(toolCallId, { ask: { [kind]: input } } as never),
	};
}
