/**
 * The tile's main action, stretched over it. It sits beside the tile's own buttons, not around them,
 * because a button inside a button is invalid and screen readers skip it. With an `href` it is a real
 * link: a modified or middle click opens a new tab, a plain one calls `onOpen`.
 */
export default function TileLink({ href, label, onOpen }) {
  if (!href) return <button type="button" className="sx-tile-link" aria-label={label} onClick={onOpen} />;
  return (
    <a
      className="sx-tile-link"
      href={href}
      aria-label={label}
      draggable="false"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      }}
      onKeyDown={(event) => {
        // Space opened tiles before they were links.
        if (event.key !== ' ') return;
        event.preventDefault();
        onOpen();
      }}
    />
  );
}
