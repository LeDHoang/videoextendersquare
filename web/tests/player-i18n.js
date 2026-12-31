// The reels player words its text with __t(key, english, vars) (ui/assets/reels.html).
// Tests run its blocks in a vm context with no app around them, so this stands in
// for window.ECHO_I18N: the English text, with {name} filled from vars.
export function englishT(key, fallback, vars) {
  if (!vars) return fallback;
  return String(fallback).replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
}
