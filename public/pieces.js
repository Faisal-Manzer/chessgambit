const base = '<rect x="9" y="31" width="22" height="4.5" rx="2"/>';
const shapes = {
  p: '<path d="M16.5 19h7l3.500 12h-14z"/><circle cx="20" cy="14" r="5.500"/>',
  r: '<path d="M11 8h4.500v3h2.500V8h4v3h2.500V8H29v8l-3 2.500V31H14V18.500L11 16z"/>',
  n: '<path d="M13 31c0-7 5.500-8.500 6.500-13.500L13 21l-3.500-3L12 11.500l6-4.500 1-3.500 3.500 3C28.500 9 31 16 28.500 31z"/><circle class="mark" cx="18" cy="11.800" r="1.300"/>',
  b: '<circle cx="20" cy="6" r="2.200"/><path d="M20 8c5 3.500 7 7.500 7 11 0 3-2 5-4 6l2 6H15l2-6c-2-1-4-3-4-6 0-3.500 2-7.500 7-11z"/><path class="line" d="M20 13.500v8M16.800 17.300h6.400"/>',
  q: '<path d="M8 12.500l6 7.500 2-10.500 4 9.500 4-9.500 2 10.500 6-7.500L28 31H12z"/><circle cx="8" cy="11" r="2"/><circle cx="16" cy="8" r="2"/><circle cx="24" cy="8" r="2"/><circle cx="32" cy="11" r="2"/>',
  k: '<path class="cross" d="M20 4v9M16.300 7.300h7.400"/><path class="cross in" d="M20 4v9M16.300 7.300h7.400"/><path d="M20 14c3-4.500 11-3.500 11 2.500 0 5-4 7.500-5 14.500H14c-1-7-5-9.500-5-14.500 0-6 8-7 11-2.500z"/>',
};
export const NAMES = { p: 'pawn', r: 'rook', n: 'knight', b: 'bishop', q: 'queen', k: 'king' };
export const piece = (color, type) =>
  `<svg class="piece ${color}" viewBox="0 0 40 40" aria-hidden="true">${shapes[type]}${base}</svg>`;
