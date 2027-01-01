// The on-screen keyboard. iOS doesn't resize the layout when it opens: it covers the bottom
// of the page and may also slide the visible part down. So measure what is really visible
// and publish it as --vv-top (hidden above) and --kb (hidden below) for the tutor and the
// game. Both are 0 unless a text field has the focus: iOS 26 can keep reporting an offset
// after the keyboard has closed.

const vv = window.visualViewport;
const root = document.documentElement;
const TEXT = "textarea, input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=button]):not([type=range])";

/** A real on-screen keyboard, not just the thin bar iPadOS shows with a hardware one. */
export let keyboardOpen = false;

const editing = () => !!document.activeElement?.matches?.(TEXT);

// What fixed elements are laid out against. innerHeight isn't reliable while the keyboard is up.
const probe = document.createElement("div");
probe.style.cssText = "position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1";
document.body.append(probe);

function update() {
  let top = 0, bottom = 0;
  if (vv && editing() && vv.scale < 1.05) {
    top = Math.max(0, Math.round(vv.offsetTop));
    bottom = Math.max(0, Math.round(probe.offsetHeight - vv.offsetTop - vv.height));
    if (top + bottom < 20) top = bottom = 0;
  }
  keyboardOpen = top + bottom > 120;
  root.style.setProperty("--vv-top", `${top}px`);
  root.style.setProperty("--kb", `${bottom}px`);
  document.getElementById("view-reader").classList.toggle("kb-open", top + bottom > 0);
  if (window.scrollY) window.scrollTo(0, 0);
}

/** Put the on-screen keyboard away. Leaves the focus alone with a hardware keyboard. */
export function hideKeyboard() {
  if (keyboardOpen && editing()) document.activeElement.blur();
}

if (vv) {
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
}
document.addEventListener("focusin", update);
document.addEventListener("focusout", () => {
  setTimeout(() => {
    update();
    if (!editing()) window.scrollTo(0, 0); // also undoes a leftover iOS offset
  }, 0);
  setTimeout(update, 400); // after the closing animation
});
// Coming back to the app, iOS can report a keyboard it isn't showing: start without one.
document.addEventListener("visibilitychange", () => { if (document.hidden) hideKeyboard(); });
