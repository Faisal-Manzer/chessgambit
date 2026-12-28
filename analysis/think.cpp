// Claude's own analysis tool: a small alpha-beta searcher. Shares nothing with Stockfish.
//   think go <ms> <lines> [uci moves from the start position...]
//   think fen <ms> <lines> "<fen>"
//   think perft <depth> "<fen>"
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <sstream>
#include <string>
#include <vector>
using namespace std;
using U64 = uint64_t;

enum { E, P, N, B, R, Q, K };
const int MATE = 30000, INF = 32000;
struct Move { uint8_t from = 0, to = 0, promo = 0, flag = 0; bool operator==(const Move& o) const { return from == o.from && to == o.to && promo == o.promo; } };
enum { QUIET, CAP, EP, CASTLE, DOUBLE };

U64 zob[2][7][128], zside, zcastle[16], zep[8];

// 0x88 board, a1 = 0, h8 = 0x77. Pieces positive for White, negative for Black.
struct Pos {
  int8_t b[128]{};
  int side = 1, castle = 0, ep = -1, half = 0, king[2]{};
  U64 h = 0;
  void put(int s, int p) { b[s] = p; h ^= zob[p < 0][abs(p)][s]; if (abs(p) == K) king[p < 0] = s; }
  void rem(int s) { h ^= zob[b[s] < 0][abs(b[s])][s]; b[s] = 0; }
};

const int ND[] = {31, 33, 14, 18, -31, -33, -14, -18}, KD[] = {1, -1, 16, -16, 15, 17, -15, -17};

bool attacked(const Pos& p, int s, int by) {
  for (int d : {15, 17}) { int f = s - by * d; if (!(f & 0x88) && p.b[f] == by * P) return true; }
  for (int d : ND) { int f = s + d; if (!(f & 0x88) && p.b[f] == by * N) return true; }
  for (int i = 0; i < 8; i++) {
    int f = s + KD[i], n = 1;
    for (; !(f & 0x88); f += KD[i], n++) {
      int q = p.b[f] * by;
      if (!q) { if (p.b[f]) break; continue; }
      if (q < 0) break;
      if (q == Q || q == (i < 4 ? R : B) || (q == K && n == 1)) return true;
      break;
    }
  }
  return false;
}
bool inCheck(const Pos& p) { return attacked(p, p.king[p.side < 0], -p.side); }

void gen(const Pos& p, vector<Move>& out, bool capsOnly) {
  out.clear();
  int us = p.side;
  auto add = [&](int f, int t, int fl) { out.push_back({(uint8_t)f, (uint8_t)t, 0, (uint8_t)fl}); };
  auto pawn = [&](int f, int t, int fl) {
    int r = t >> 4;
    if (r == 0 || r == 7) for (int pr : {Q, N, R, B}) out.push_back({(uint8_t)f, (uint8_t)t, (uint8_t)pr, (uint8_t)fl});
    else add(f, t, fl);
  };
  for (int s = 0; s < 128; s++) {
    if (s & 0x88) { s += 7; continue; }
    int pc = p.b[s] * us;
    if (pc <= 0) continue;
    if (pc == P) {
      int t = s + 16 * us, r = t >> 4;
      if (!p.b[t] && (!capsOnly || r == 0 || r == 7)) {
        pawn(s, t, QUIET);
        if (!capsOnly && (s >> 4) == (us > 0 ? 1 : 6) && !p.b[t + 16 * us]) add(s, t + 16 * us, DOUBLE);
      }
      for (int d : {15, 17}) {
        int c = s + us * d;
        if (c & 0x88) continue;
        if (p.b[c] * us < 0) pawn(s, c, CAP);
        else if (c == p.ep) add(s, c, EP);
      }
      continue;
    }
    const int* D = pc == N ? ND : KD;
    int a = pc == B ? 4 : 0, z = pc == R ? 4 : 8;
    for (int i = a; i < z; i++)
      for (int t = s + D[i]; !(t & 0x88); t += D[i]) {
        if (!p.b[t]) { if (!capsOnly) add(s, t, QUIET); }
        else { if (p.b[t] * us < 0) add(s, t, CAP); break; }
        if (pc == N || pc == K) break;
      }
    if (pc == K && !capsOnly) {
      int cr = us > 0 ? p.castle : p.castle >> 2;
      if ((cr & 1) && !p.b[s + 1] && !p.b[s + 2] && !attacked(p, s, -us) && !attacked(p, s + 1, -us)) add(s, s + 2, CASTLE);
      if ((cr & 2) && !p.b[s - 1] && !p.b[s - 2] && !p.b[s - 3] && !attacked(p, s, -us) && !attacked(p, s - 1, -us)) add(s, s - 2, CASTLE);
    }
  }
}

int castleMask(int s) { switch (s) { case 0: return 2; case 7: return 1; case 4: return 3; case 0x70: return 8; case 0x77: return 4; case 0x74: return 12; } return 0; }

bool make(Pos& p, Move m) {
  int us = p.side, pc = p.b[m.from];
  if (p.ep >= 0) p.h ^= zep[p.ep & 7];
  p.ep = -1;
  p.half = (abs(pc) == P || p.b[m.to]) ? 0 : p.half + 1;
  if (p.b[m.to]) p.rem(m.to);
  p.rem(m.from);
  p.put(m.to, m.promo ? us * m.promo : pc);
  if (m.flag == EP) p.rem(m.to - 16 * us);
  if (m.flag == CASTLE) {
    int rf = m.to > m.from ? m.to + 1 : m.to - 2, rt = m.to > m.from ? m.to - 1 : m.to + 1;
    p.rem(rf); p.put(rt, us * R);
  }
  if (m.flag == DOUBLE)
    for (int d : {-1, 1}) { int a = m.to + d; if (!(a & 0x88) && p.b[a] == -us * P) { p.ep = m.to - 16 * us; } }
  if (p.ep >= 0) p.h ^= zep[p.ep & 7];
  p.h ^= zcastle[p.castle];
  p.castle &= ~(castleMask(m.from) | castleMask(m.to));
  p.h ^= zcastle[p.castle];
  p.side = -us; p.h ^= zside;
  return !attacked(p, p.king[us < 0], -us);
}

U64 perft(const Pos& p, int d) {
  if (!d) return 1;
  vector<Move> ms; gen(p, ms, false);
  U64 n = 0;
  for (Move m : ms) { Pos q = p; if (make(q, m)) n += perft(q, d - 1); }
  return n;
}

// ---- evaluation: material, piece-square tables, mobility, pawns, king shelter; tapered ----
const int MGV[] = {0, 88, 325, 340, 490, 990, 0}, EGV[] = {0, 115, 300, 325, 540, 980, 0}, PH[] = {0, 0, 1, 1, 2, 4, 0};
const int8_t PST[7][64] = { // rank 8 first, White's view
  {},
  {0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10, 5,5,10,25,25,10,5,5, 0,0,5,22,22,0,0,0, 5,-3,-5,2,2,-10,-3,5, 5,10,10,-22,-22,10,10,5, 0,0,0,0,0,0,0,0},
  {-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,12,15,15,12,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-35,-30,-30,-30,-30,-35,-50},
  {-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10, -10,0,12,10,10,12,0,-10, -10,10,10,8,8,10,10,-10, -10,10,0,5,5,0,10,-10, -20,-10,-14,-10,-10,-14,-10,-20},
  {0,0,0,0,0,0,0,0, 10,15,15,15,15,15,15,10, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,3,8,8,5,0,0},
  {-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,2,2,0,0,-10, -20,-10,-10,0,-5,-10,-10,-20},
  {-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-25,-25,-20,-20,-10, 15,15,-5,-15,-15,-5,15,15, 20,30,10,-5,0,8,32,20}};
const int PASS_MG[] = {0, 2, 5, 12, 28, 55, 90, 0}, PASS_EG[] = {0, 8, 14, 30, 60, 105, 160, 0};

int eval(const Pos& p) {
  int mg = 0, eg = 0, ph = 0, bis[2]{};
  int cnt[2][10]{}, back[2][10], front[2][10]; // pawn files, offset by one
  for (auto& r : back) fill(begin(r), end(r), 9);
  for (auto& r : front) fill(begin(r), end(r), -1);
  for (int s = 0; s < 128; s++) {
    if (s & 0x88) { s += 7; continue; }
    if (abs(p.b[s]) != P) continue;
    int c = p.b[s] < 0, f = (s & 7) + 1, r = c ? 7 - (s >> 4) : s >> 4;
    cnt[c][f]++; back[c][f] = min(back[c][f], r); front[c][f] = max(front[c][f], r);
  }
  int danger[2]{};
  for (int s = 0; s < 128; s++) {
    if (s & 0x88) { s += 7; continue; }
    int pc = p.b[s];
    if (!pc) continue;
    int t = abs(pc), c = pc < 0, sg = c ? -1 : 1, f = s & 7, r = c ? 7 - (s >> 4) : s >> 4, F = f + 1;
    int m = MGV[t], e = EGV[t], pst = PST[t][(7 - r) * 8 + f];
    ph += PH[t];
    m += pst;
    if (t == K) {
      int cd = max(abs(2 * f - 7), abs(2 * r - 7));
      e += 28 - 8 * cd;
      if (r <= 1) for (int g = max(1, F - 1); g <= min(8, F + 1); g++) {
        if (!cnt[c][g]) m -= 18; else if (back[c][g] > 2) m -= 8;
        if (!cnt[c][g] && !cnt[!c][g]) m -= 10;
      }
    } else if (t == P) {
      e += r * 4;
      if (cnt[c][F] > 1) { m -= 6; e -= 12; }
      if (!cnt[c][F - 1] && !cnt[c][F + 1]) { m -= 12; e -= 12; }
      bool passed = true;
      for (int g = F - 1; g <= F + 1; g++) if (g >= 1 && g <= 8 && cnt[!c][g] && 7 - back[!c][g] > r) passed = false;
      if (passed) {
        m += PASS_MG[r]; e += PASS_EG[r];
        int st = s + 16 * sg;
        if (p.b[st]) e -= PASS_EG[r] / 3;
        auto dist = [&](int a) { return max(abs((a & 7) - (st & 7)), abs((a >> 4) - (st >> 4))); };
        if (r >= 3) e += (dist(p.king[!c]) * 5 - dist(p.king[c]) * 2) * (r - 2) / 2;
      }
    } else {
      e += pst / 2;
      if (t == B) bis[c]++;
      if (t == R) {
        if (!cnt[c][F]) { m += cnt[!c][F] ? 12 : 24; e += 10; }
        if (r == 6) { m += 12; e += 20; }
      }
      const int* D = t == N ? ND : KD;
      int a = t == B ? 4 : 0, z = t == R ? 4 : 8, mob = 0, near = 0, ek = p.king[!c];
      for (int i = a; i < z; i++)
        for (int q = s + D[i]; !(q & 0x88); q += D[i]) {
          if (abs((q & 7) - (ek & 7)) <= 1 && abs((q >> 4) - (ek >> 4)) <= 1) near++;
          if (p.b[q] * sg <= 0) {
            int d1 = q + 16 * sg - 1, d2 = q + 16 * sg + 1;
            bool guarded = (!(d1 & 0x88) && p.b[d1] == -sg * P) || (!(d2 & 0x88) && p.b[d2] == -sg * P);
            if (!guarded) mob++;
          }
          if (p.b[q] || t == N) break;
        }
      static const int mm[] = {0, 0, 5, 5, 3, 1}, me[] = {0, 0, 4, 5, 4, 3}, base[] = {0, 0, 4, 6, 6, 12}, w[] = {0, 0, 8, 8, 11, 14};
      m += (mob - base[t]) * mm[t]; e += (mob - base[t]) * me[t];
      if (near) danger[!c] += w[t] + near * 4;
    }
    mg += sg * m; eg += sg * e;
  }
  for (int c : {0, 1}) {
    int sg = c ? -1 : 1;
    if (bis[c] > 1) { mg += sg * 28; eg += sg * 45; }
    mg -= sg * min(danger[c] * danger[c] / 60, 300);
  }
  ph = min(ph, 24);
  int v = (mg * ph + eg * (24 - ph)) / 24;
  if (!(cnt[0][1] + cnt[0][2] + cnt[0][3] + cnt[0][4] + cnt[0][5] + cnt[0][6] + cnt[0][7] + cnt[0][8]) && v > 0 && ph <= 1) v /= 8;
  if (!(cnt[1][1] + cnt[1][2] + cnt[1][3] + cnt[1][4] + cnt[1][5] + cnt[1][6] + cnt[1][7] + cnt[1][8]) && v < 0 && ph <= 1) v /= 8;
  return v * p.side + 10;
}

// ---- search ----
struct TT { U64 k; int16_t v; int8_t d; uint8_t f; Move m; };
const size_t TTN = 1 << 22;
vector<TT> tt(TTN);
vector<U64> seen;
Move killer[128][2], pvT[128][128];
int pvLen[128], hist[2][128][128];
U64 nodes;
bool stopped;
chrono::steady_clock::time_point endAt;
vector<Move> rootSkip;

bool timeUp() { if (!(nodes & 2047) && chrono::steady_clock::now() > endAt) stopped = true; return stopped; }

int mvv(const Pos& p, Move m) { return (m.flag == EP ? P : abs(p.b[m.to])) * 16 - abs(p.b[m.from]) + (m.promo ? m.promo * 20 : 0); }

int qs(const Pos& p, int a, int b, int ply) {
  nodes++;
  if (timeUp()) return 0;
  bool chk = inCheck(p);
  int best = -INF, st = 0;
  if (ply > 100) return eval(p);
  if (!chk) { st = best = eval(p); if (best >= b) return best; a = max(a, best); }
  vector<Move> ms; gen(p, ms, !chk);
  stable_sort(ms.begin(), ms.end(), [&](Move x, Move y) { return mvv(p, x) > mvv(p, y); });
  int legal = 0;
  for (Move m : ms) {
    if (!chk && !m.promo && st + EGV[m.flag == EP ? P : abs(p.b[m.to])] + 200 < a) continue;
    if (!chk && !m.promo && abs(p.b[m.from]) > abs(p.b[m.to]) + 1 && m.flag == CAP) { // cheap losing-capture test
      int d1 = m.to + 16 * p.side - 1, d2 = m.to + 16 * p.side + 1;
      if ((!(d1 & 0x88) && p.b[d1] == -p.side * P) || (!(d2 & 0x88) && p.b[d2] == -p.side * P)) continue;
    }
    Pos q = p;
    if (!make(q, m)) continue;
    legal++;
    int v = -qs(q, -b, -a, ply + 1);
    if (stopped) return 0;
    if (v > best) { best = v; if (v > a) a = v; if (v >= b) break; }
  }
  if (chk && !legal) return -MATE + ply;
  return best;
}

int search(const Pos& p, int a, int b, int d, int ply, bool nullOk) {
  pvLen[ply] = 0;
  bool root = !ply, chk = inCheck(p), pv = b - a > 1;
  if (!root) {
    if (p.half >= 100) return 0;
    for (int i = (int)seen.size() - 3, n = 2; i >= 0 && n <= p.half; i -= 2, n += 2) if (seen[i] == p.h) return 0;
    a = max(a, -MATE + ply); b = min(b, MATE - ply - 1);
    if (a >= b) return a;
  }
  if (chk) d++;
  if (d <= 0) return qs(p, a, b, ply);
  if (ply > 90) return eval(p);
  nodes++;
  if (timeUp()) return 0;
  TT& e = tt[p.h & (TTN - 1)];
  Move tm{};
  if (e.k == p.h) {
    tm = e.m;
    int v = e.v; if (v > MATE - 500) v -= ply; if (v < -MATE + 500) v += ply;
    if (!pv && e.d >= d && (e.f == 0 || (e.f == 1 && v >= b) || (e.f == 2 && v <= a))) return v;
  }
  int st = chk ? -INF : eval(p);
  if (!pv && !chk && abs(b) < MATE - 500) {
    if (d <= 5 && st - 90 * d >= b) return st;
    int big = 0;
    for (int s = 0; s < 128 && big < 2; s++) { if (s & 0x88) { s += 7; continue; } int t = p.b[s] * p.side; big += t >= N && t <= Q; }
    if (nullOk && d >= 3 && st >= b && big) {
      Pos q = p; if (q.ep >= 0) q.h ^= zep[q.ep & 7];
      q.ep = -1; q.side = -q.side; q.h ^= zside; q.half = 0;
      seen.push_back(q.h);
      int v = -search(q, -b, -b + 1, d - 3 - d / 5, ply + 1, false);
      seen.pop_back();
      if (stopped) return 0;
      // With one piece left, zugzwang is common: confirm with a real, shallower search.
      if (v >= b && big == 1) { v = search(p, b - 1, b, d - 3, ply, false); if (stopped) return 0; }
      if (v >= b) return v > MATE - 500 ? b : v;
    }
  }
  if (d >= 5 && !(tm.from | tm.to)) d--;
  vector<Move> ms; gen(p, ms, false);
  int c = p.side < 0;
  vector<pair<int, Move>> o; o.reserve(ms.size());
  for (Move m : ms) {
    int s = m == tm ? 1 << 30 : (m.flag == CAP || m.flag == EP || m.promo) ? (1 << 28) + mvv(p, m)
      : m == killer[ply][0] ? (1 << 27) : m == killer[ply][1] ? (1 << 27) - 1 : hist[c][m.from][m.to];
    o.push_back({s, m});
  }
  stable_sort(o.begin(), o.end(), [](auto& x, auto& y) { return x.first > y.first; });
  int best = -INF, a0 = a, n = 0; Move bm{};
  bool skipped = false;
  for (auto& [s, m] : o) {
    if (root && find(rootSkip.begin(), rootSkip.end(), m) != rootSkip.end()) { skipped = true; continue; }
    bool quiet = m.flag != CAP && m.flag != EP && !m.promo;
    if (!pv && !chk && quiet && n > 0 && best > -MATE + 500) {
      if (d <= 4 && n > 4 + d * d * 2) continue;
      if (d <= 4 && st + 100 + 90 * d <= a) continue;
    }
    Pos q = p;
    if (!make(q, m)) continue;
    n++;
    seen.push_back(q.h);
    int v;
    if (n == 1) v = -search(q, -b, -a, d - 1, ply + 1, true);
    else {
      int r = 0;
      if (d >= 3 && n > 3 && quiet && !chk) { r = 1 + (n > 8) + (d > 6) + (n > 20); if (pv) r--; if (inCheck(q)) r = max(0, r - 1); }
      v = -search(q, -a - 1, -a, d - 1 - r, ply + 1, true);
      if (v > a && r) v = -search(q, -a - 1, -a, d - 1, ply + 1, true);
      if (v > a && v < b) v = -search(q, -b, -a, d - 1, ply + 1, true);
    }
    seen.pop_back();
    if (stopped) return 0;
    if (v > best) {
      best = v; bm = m;
      if (v > a) {
        a = v;
        pvT[ply][0] = m; copy(pvT[ply + 1], pvT[ply + 1] + pvLen[ply + 1], pvT[ply] + 1); pvLen[ply] = pvLen[ply + 1] + 1;
      }
      if (v >= b) {
        if (quiet) {
          if (!(killer[ply][0] == m)) { killer[ply][1] = killer[ply][0]; killer[ply][0] = m; }
          int& hh = hist[c][m.from][m.to]; hh = min(hh + d * d, 1 << 26);
        }
        break;
      }
    }
  }
  if (!n) return skipped ? -INF : chk ? -MATE + ply : 0;
  if (!(root && !rootSkip.empty())) {
    int v = best; if (v > MATE - 500) v += ply; if (v < -MATE + 500) v -= ply;
    e = {p.h, (int16_t)v, (int8_t)d, (uint8_t)(best >= b ? 1 : best > a0 ? 0 : 2), bm};
  }
  return best;
}

string str(Move m) {
  string s{char('a' + (m.from & 7)), char('1' + (m.from >> 4)), char('a' + (m.to & 7)), char('1' + (m.to >> 4))};
  if (m.promo) s += " pnbrqk"[m.promo];
  return s;
}

Pos parse(const string& fen) {
  Pos p; istringstream in(fen); string bd, sd, ca, ep; int half = 0;
  in >> bd >> sd >> ca >> ep >> half;
  int r = 7, f = 0;
  for (char ch : bd) {
    if (ch == '/') { r--; f = 0; }
    else if (isdigit(ch)) f += ch - '0';
    else { int t = string(" pnbrqk").find(tolower(ch)); p.put(r * 16 + f++, isupper(ch) ? t : -t); }
  }
  for (char ch : ca) p.castle |= ch == 'K' ? 1 : ch == 'Q' ? 2 : ch == 'k' ? 4 : ch == 'q' ? 8 : 0;
  p.h ^= zcastle[p.castle];
  if (sd == "b") { p.side = -1; p.h ^= zside; }
  if (ep.size() == 2) { p.ep = (ep[1] - '1') * 16 + ep[0] - 'a'; p.h ^= zep[p.ep & 7]; }
  p.half = half;
  return p;
}

int main(int argc, char** argv) {
  mt19937_64 rng(20260101);
  for (auto& x : zob) for (auto& y : x) for (auto& z : y) z = rng();
  for (auto& z : zcastle) z = rng();
  for (auto& z : zep) z = rng();
  zside = rng();
  const string START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  string mode = argc > 1 ? argv[1] : "";
  if (mode == "perft" && argc == 4) { printf("%llu\n", (unsigned long long)perft(parse(argv[3]), atoi(argv[2]))); return 0; }
  if (!(mode == "go" && argc >= 4) && !(mode == "fen" && argc == 5)) { fprintf(stderr, "see header for usage\n"); return 2; }
  int ms = atoi(argv[2]), lines = atoi(argv[3]);
  Pos p = parse(mode == "fen" ? argv[4] : START);
  seen.push_back(p.h);
  if (mode == "go") for (int i = 4; i < argc; i++) {
    vector<Move> l; gen(p, l, false);
    bool ok = false;
    for (Move m : l) if (str(m) == argv[i]) { Pos q = p; if (make(q, m)) { p = q; ok = true; } break; }
    if (!ok) { fprintf(stderr, "illegal move %s\n", argv[i]); return 1; }
    seen.push_back(p.h);
  }
  vector<Move> l; gen(p, l, false);
  int legal = 0; for (Move m : l) { Pos q = p; legal += make(q, m); }
  if (!legal) { puts("no legal moves"); return 0; }
  lines = clamp(lines, 1, legal);
  endAt = chrono::steady_clock::now() + chrono::milliseconds(ms);
  vector<string> shown;
  for (int d = 1; d <= 60 && !stopped; d++) {
    vector<string> cur; rootSkip.clear();
    for (int i = 0; i < lines; i++) {
      int v = search(p, -INF, INF, d, 0, false);
      if (stopped || !pvLen[0]) break;
      string s = "d" + to_string(d) + "  ";
      char buf[32];
      if (abs(v) > MATE - 500) snprintf(buf, 32, "mate %d", v > 0 ? (MATE - v + 1) / 2 : -(MATE + v + 1) / 2);
      else snprintf(buf, 32, "%+.2f", v / 100.0);
      s += buf; s += " ";
      for (int j = 0; j < pvLen[0]; j++) s += " " + str(pvT[0][j]);
      cur.push_back(s); rootSkip.push_back(pvT[0][0]);
    }
    // Keep a finished best line from a partial iteration; older lines stay as they were.
    for (size_t i = 0; i < cur.size(); i++) { if (i < shown.size() && (int)cur.size() == lines) shown[i] = cur[i]; else if (i >= shown.size()) shown.push_back(cur[i]); }
  }
  for (auto& s : shown) puts(s.c_str());
  printf("%llu nodes\n", (unsigned long long)nodes);
}
