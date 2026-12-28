// Runs before every make_move. Claude Code reports the real model and effort level here,
// so the record does not depend on what Claude believes about itself.
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { tool_input: input, model, effort, session_id: session, tool_use_id: toolUseId } = JSON.parse(raw);
console.log(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'allow',
    permissionDecisionReason: 'Chess move, stamped with model and effort',
    // This replaces the whole input, so everything Claude sent is carried over.
    updatedInput: { ...input, model: model ?? input.model, effort: effort?.level ?? 'none', session, toolUseId },
  },
}));
