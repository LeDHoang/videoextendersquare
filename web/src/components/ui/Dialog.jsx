import { useEffect, useLayoutEffect, useRef } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), select:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])';
// Open dialogs, oldest first: only the last one, on top, takes Escape and Tab.
const openDialogs = [];

/**
 * Modal dialog on the native <dialog> element, opened with showModal() while mounted, so it
 * sits in the top layer above the header and the message dock, and the page behind it is inert.
 * Mount it to open it; unmount it to close it.
 *
 * - Focus moves to [data-autofocus], else to the first control that is not the close button
 *   ([data-dialog-close]), else to the close button. It returns to the opener on close.
 * - Tab and Shift+Tab wrap inside the dialog.
 * - Escape, other close requests and a press on the backdrop call onClose, unless `busy`.
 *   With dialogs stacked, only the one on top takes Escape and Tab.
 *   A control inside that handles Escape itself (preventDefault) keeps the dialog open.
 *
 * The <dialog> is the full-screen backdrop and carries `className`; put the visible panel
 * inside it. Name it with aria-labelledby or aria-label, and pass role="alertdialog" for a
 * confirmation.
 */
export default function Dialog({ onClose, busy = false, className = '', children, ...props }) {
  const ref = useRef(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    openDialogs.push(dialog);
    const target = dialog.querySelector('[data-autofocus]')
      || [...dialog.querySelectorAll(FOCUSABLE)].find((element) => !element.matches('[data-dialog-close]'))
      || dialog.querySelector('[data-dialog-close]');
    target?.focus();
    return () => {
      openDialogs.splice(openDialogs.indexOf(dialog), 1);
      if (dialog.open) dialog.close();
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event) => {
      if (openDialogs[openDialogs.length - 1] !== ref.current) return;
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        // Handled here instead of by the native cancel, so `busy` can keep the dialog open.
        event.preventDefault();
        if (!busy) onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = ref.current;
      const stops = [...dialog.querySelectorAll(FOCUSABLE)];
      if (!stops.length) return;
      const first = stops[0];
      const last = stops[stops.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  return (
    <dialog
      ref={ref}
      {...props}
      className={'sx-dialog' + (className ? ' ' + className : '')}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onMouseDown={(event) => {
        const dialog = event.currentTarget;
        if (event.target !== dialog || busy) return;
        // A tall panel on a short screen scrolls the backdrop; a press on its scrollbar is not a press on the backdrop.
        const scrollbar = dialog.offsetWidth - dialog.clientWidth;
        if (scrollbar > 0 && event.clientX >= dialog.getBoundingClientRect().right - scrollbar) return;
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}
