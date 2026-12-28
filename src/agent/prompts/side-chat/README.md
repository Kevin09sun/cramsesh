# Side-chat prompts

The side-question helper composes `00-base.md`, then the shared `10-voice.md`, `15-accuracy.md` and `40-formatting.md` fragments (honoring enabled shared overrides), then `90-style.md`. Its composition lives in [`src/agent/side-chat.ts`](../../side-chat.ts). These side-only fragments are fixed source text and are not exposed as editable override segments.
