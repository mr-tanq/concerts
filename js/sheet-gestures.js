// sheet-gestures.js
//
// Bottom sheets close by deliberate downward drag at the top, or tapping
// their backdrop. Always use the sheet's own close button so cleanup and
// Back-button history stay in sync.

const PANELS = ".sheet-inner, .veil > .panel";
const ROOTS = ".sheet-root, .veil";
const CLOSE = ".sheet-close, #set-close";
const CONTROLS = "a, button, input, textarea, select, label, summary, [contenteditable], [role=button], [role=slider], [role=checkbox], [role=switch]";
const CLOSE_AFTER_PX = 110;
const DIRECTION_SLOP = 8;

function closeButton(panel) {
  return panel.closest(ROOTS)?.querySelector(CLOSE);
}

function hasScrolledContent(target, panel) {
  for (let node = target; node && node !== panel; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
  }
  return panel.scrollTop > 0;
}

export function initSheetGestures(doc = document) {
  let drag = null;
  let closingPanel = null;

  function cancel() {
    if (drag?.active) {
      drag.panel.style.transition = "";
      drag.panel.style.transform = "";
    }
    drag = null;
  }

  doc.addEventListener("touchstart", (event) => {
    // A second finger interrupts a drag, including its visual transform.
    cancel();
    const panel = event.target.closest?.(PANELS);
    if (!panel || panel === closingPanel || event.touches.length !== 1 ||
        event.target.closest?.(CONTROLS) || hasScrolledContent(event.target, panel)) return;
    const button = closeButton(panel);
    if (!button) return; // A prompt without a close action must not slide away.
    const touch = event.touches[0];
    drag = { panel, button, id: touch.identifier, x0: touch.clientX, y0: touch.clientY, dy: 0, active: false };
  }, { passive: true });

  doc.addEventListener("touchmove", (event) => {
    if (!drag) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== drag.id ||
        !event.cancelable || !drag.panel.isConnected || drag.panel.scrollTop > 0) {
      cancel(); return;
    }
    const dx = touch.clientX - drag.x0, dy = touch.clientY - drag.y0;
    if (!drag.active) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DIRECTION_SLOP) return;
      // Once the first meaningful motion belongs to scroll / horizontal
      // content, never steal the rest of that gesture for dismissal.
      if (dy <= 0 || dy <= 1.25 * Math.abs(dx)) { cancel(); return; }
      drag.active = true;
      // The entrance animation fills its final transform even when it has
      // finished. Remove it once dragging so the inline transform can work.
      drag.panel.style.animation = "none";
      drag.panel.style.transition = "none";
    }
    if (dy <= 0) { cancel(); return; }
    event.preventDefault();
    drag.dy = dy;
    drag.panel.style.transform = `translateY(${dy}px)`;
  }, { passive: false });

  doc.addEventListener("touchend", (event) => {
    if (!drag) return;
    if (event.touches.length || !Array.from(event.changedTouches).some(touch => touch.identifier === drag.id)) {
      cancel(); return;
    }
    const { panel, button, dy, active } = drag;
    if (!active || dy <= CLOSE_AFTER_PX) { cancel(); return; }
    drag = null;
    panel.style.transition = "";
    panel.style.transform = "translateY(100%)";
    closingPanel = panel;
    setTimeout(() => {
      if (closingPanel === panel) closingPanel = null;
      // Back or another action might have replaced the sheet during exit.
      if (panel.isConnected && button.isConnected && closeButton(panel) === button) button.click();
      else panel.style.transform = "";
    }, 180);
  }, { passive: true });

  // Interrupted touch sequences never confirm a dismissal.
  doc.addEventListener("touchcancel", cancel, { passive: true });

  doc.addEventListener("click", (event) => {
    if (event.target.classList?.contains("sheet-root")) {
      const panel = event.target.querySelector(".sheet-inner");
      if (panel) closeButton(panel)?.click();
    }
  });
}
