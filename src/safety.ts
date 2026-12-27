const SELF_HARM_PATTERNS: RegExp[] = [
  /покончить\s+с\s+собой/i,
  /хочу\s+умереть/i,
  /не\s+хочу\s+жить/i,
  /суицид/i,
  /вскрыть\s+вены/i,
  /порезать\s+себя/i,
  /навредить\s+себе/i,
  /спрыгнуть\s+с/i,
  /выброситься/i,
  /убить\s+себя/i,
];

export function detectSelfHarm(text?: string | null): boolean {
  if (!text) return false;
  return SELF_HARM_PATTERNS.some((re) => re.test(text));
}
