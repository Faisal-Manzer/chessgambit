// A player is an exact setup. Any difference in model, effort, engine help or Elo makes another player.
export function modelName(model) {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|[-[])/.exec(model ?? '');
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : model;
}

export function describe({ kind, model = null, effort = null, help = null, elo = null, ms = null }) {
  const base = { kind, model: null, effort: null, help: null, elo: null, ms: null };
  if (kind === 'you') return { ...base, key: 'human', name: 'Human' };
  if (kind === 'stockfish')
    return { ...base, elo, ms, key: `stockfish|${elo ?? 'full'}|${ms}`, name: `Stockfish ${elo ?? 'full strength'}` };
  if (model === 'analysis-script') return { ...base, key: 'script', name: 'Search script' };
  return {
    ...base, model, effort, help: Number(help), key: `claude|${model}|${effort}|${help ? 'engine' : 'alone'}`,
    name: `${modelName(model) ?? 'Claude, model unknown'}, ${effort ?? 'effort unknown'}, ${help ? 'with engine' : 'no engine'}`,
  };
}
