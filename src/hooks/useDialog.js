import { useEffect, useRef } from "react";

// The keyboard in a window over the page (#192): the focus goes into the
// window when it opens and back to where it was when it closes, and Escape
// closes it, as its close button does. Until then the page behind it is out of
// reach (inert), for Tab and for a screen reader (#193). So the window has to be
// on document.body (createPortal), outside the page.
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
    const page = document.getElementById("root");
    focused.current?.focus({ preventScroll: true });
    page.inert = true;
    const onKeyDown = (event) => {
      // While Korean is being typed, Escape is for the letter being composed.
      if (event.key === "Escape" && !event.isComposing) close.current?.();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      page.inert = false;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  return focused;
}
