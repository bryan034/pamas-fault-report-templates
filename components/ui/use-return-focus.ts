import * as React from "react";

type AutoFocusHandler = (event: Event) => void;

/**
 * Radix returns focus only to a Dialog.Trigger. Dialogs opened from state have
 * none, so this returns focus to the control that was focused when they opened.
 */
export function useReturnFocus(onOpen?: AutoFocusHandler, onClose?: AutoFocusHandler) {
  const opener = React.useRef<Element | null>(null);
  return {
    onOpenAutoFocus: (event: Event) => {
      opener.current = document.activeElement;
      onOpen?.(event);
    },
    onCloseAutoFocus: (event: Event) => {
      onClose?.(event);
      const target = opener.current;
      if (event.defaultPrevented || document.activeElement !== document.body) return;
      if (target instanceof HTMLElement && target !== document.body && target.isConnected) {
        event.preventDefault();
        target.focus();
      }
    },
  };
}
