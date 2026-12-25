// Which commands fit what was typed after "/", and which files after "@". The page and the terminal use the same list and the same order.

const MENTION = /(?:^|\s)@(?:"([^"\n]*)|([^\s"]*))$/;

/** The file name being typed after "@" at the end of the text, or undefined. */
export function mentionOf(text) {
  const m = MENTION.exec(text);
  return m ? (m[1] ?? m[2]) : undefined;
}

/** `files`: what GET /api/files returns for it. */
export function filesFor(text, files) {
  const m = MENTION.exec(text);
  const before = m ? text.slice(0, m.index + m[0].indexOf('@')) : text;
  return files.map((f) => ({ value: `${before}@${/\s/.test(f) ? `"${f}"` : f}`, text: f, about: '', file: true }));
}

/** `all`: what GET /api/commands returns. */
export function menuFor(line, all) {
  if (!line.startsWith('/') || line.includes('\n')) return [];
  const space = line.indexOf(' ');
  const typed = (space < 0 ? line.slice(1) : line.slice(1, space)).toLowerCase();
  if (/[/\\]/.test(typed)) return []; // a path
  const names = (e) => [e.name, ...(e.aliases ?? [])];
  if (space >= 0) {
    const entry = all.find((e) => names(e).includes(typed));
    const start = line.lastIndexOf(' ') + 1;
    const last = line.slice(start).toLowerCase();
    return (entry?.choices ?? []).filter((c) => c.toLowerCase().startsWith(last) && c.toLowerCase() !== last).map((c) => ({ value: `${line.slice(0, start)}${c}`, text: c, about: '' }));
  }
  const plain = (s) => s.toLowerCase().replace(/[:_-]/g, '');
  const want = plain(typed);
  const rank = (e) => Math.min(...names(e).map((n, i) => (n === typed ? 0 : plain(n).startsWith(want) ? 1 : n.split(/[:_-]/).some((w) => w.startsWith(want)) ? 3 : want.length > 1 && plain(n).includes(want) ? 5 : 9) + (i ? 1 : 0)));
  // A command that is missing here is only named when asked for by its whole name.
  return all.map((e) => [rank(e), e]).filter(([r, e]) => r < 9 && (e.support !== 'none' || names(e).includes(typed))).sort((a, b) => a[0] - b[0])
    .map(([, e]) => ({ value: `/${e.name}`, text: `/${e.name}${e.args ? ` ${e.args}` : ''}`, about: e.support === 'none' ? `not available: ${e.note ?? e.summary}` : e.summary, entry: e }));
}
