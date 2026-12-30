import { useEffect, useRef } from "react";

// The keyboard in a window over the page (#192): the focus goes into the
// window when it opens and back to where it was when it closes, and Escape
// closes it, as its close button does.
//
// Returns the ref for the element that takes the focus, which needs
// tabIndex={-1}: the window itself, or the part of it that scrolls. Pass
// `onClose` null while the window must stay (saving).
export default function useDialog(open, onClose) {
  const focused = useRef(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement;
    focused.current?.focus({ preventScroll: true });
    const onKeyDown = (event) => {
      // While Korean is being typed, Escape is for the letter being composed.
      if (event.key === "Escape" && !event.isComposing) close.current?.();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return focused;
}
