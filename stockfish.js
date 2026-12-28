import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// One UCI process. Searches run one at a time; a new request stops the current one.
export class Stockfish {
  #proc = null;
  #waiter = null;
  #queue = Promise.resolve();

  constructor({ threads = 2, lines = 1, path = process.env.STOCKFISH_PATH || 'stockfish' } = {}) {
    this.path = path;
    this.threads = threads;
    this.lines = lines;
  }

  #send(line) { this.#proc?.stdin.write(line + '\n'); }

  #until(prefix) {
    return new Promise((resolve, reject) => { this.#waiter = { prefix, resolve, reject }; });
  }

  async #start() {
    if (this.#proc) return;
    const proc = spawn(this.path, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.#proc = proc;
    const fail = (err) => {
      if (this.#proc !== proc) return;
      this.#proc = null;
      this.#waiter?.reject(err);
      this.#waiter = null;
    };
    proc.on('error', fail);
    proc.on('exit', (code) => fail(new Error(`Stockfish exited (code ${code})`)));
    proc.stdin.on('error', () => {});
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (line.startsWith('id name ')) this.name = line.slice(8);
      this.#read(line);
      if (this.#waiter && line.startsWith(this.#waiter.prefix)) {
        const { resolve } = this.#waiter;
        this.#waiter = null;
        resolve(line);
      }
    });
    const ok = this.#until('uciok');
    this.#send('uci');
    await ok;
    this.#send('setoption name Threads value ' + this.threads);
    this.#send('setoption name Hash value 128');
    this.#send('setoption name MultiPV value ' + this.lines);
  }

  // Resolves to { move, depth, nodes, lines } with scores for the side to move.
  search(uciMoves, { elo, full, ms }) {
    const run = this.#queue.then(async () => {
      await this.#start();
      this.#send(`setoption name UCI_LimitStrength value ${!full}`);
      if (!full) this.#send(`setoption name UCI_Elo value ${elo}`);
      if (uciMoves.length < 2) this.#send('ucinewgame');
      const ready = this.#until('readyok');
      this.#send('isready');
      await ready;
      this.#send(`position startpos${uciMoves.length ? ' moves ' + uciMoves.join(' ') : ''}`);
      this.info = { depth: 0, nodes: 0, lines: [], history: [] };
      const best = this.#until('bestmove');
      this.#send(`go movetime ${ms}`);
      const move = (await best).split(' ')[1];
      return { move, ...this.info };
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  #read(line) {
    const m = /^info .*?\bdepth (\d+).*?(?: multipv (\d+))? score (cp|mate) (-?\d+)(?! (?:lower|upper)bound).*? nodes (\d+).* pv (.+)$/.exec(line);
    if (!m || !this.info) return;
    const [, depth, rank, unit, value, nodes, pv] = m;
    this.info.lines[(rank ?? 1) - 1] = { [unit]: Number(value), depth: Number(depth), pv: pv.trim().split(' ') };
    // How the first choice changed as the search went deeper.
    if ((rank ?? '1') === '1') this.info.history.push({ depth: Number(depth), [unit]: Number(value), move: pv.split(' ')[0], nodes: Number(nodes) });
    this.info.nodes = Number(nodes);
    this.info.depth = this.info.lines[0]?.depth ?? 0;
  }

  // Moves at once: a search still running is for a position nobody needs any more.
  bestMove(uciMoves, options) {
    this.stop();
    return this.search(uciMoves, options);
  }

  // Full strength, scores from White's side.
  async evaluate(uciMoves, ms) {
    const { depth, nodes, lines, history } = await this.search(uciMoves, { full: true, ms });
    if (!lines[0]) return null;
    const sign = uciMoves.length % 2 ? -1 : 1;
    const flip = ({ cp, mate, ...rest }) => (cp === undefined ? { mate: mate * sign, ...rest } : { cp: cp * sign, ...rest });
    const all = lines.filter(Boolean).map(flip);
    const { cp, mate } = all[0];
    return { ...(cp === undefined ? { mate } : { cp }), depth, nodes, lines: all, history: history.map(flip) };
  }

  stop() { this.#send('stop'); }
  quit() { this.#proc?.kill(); }
}
