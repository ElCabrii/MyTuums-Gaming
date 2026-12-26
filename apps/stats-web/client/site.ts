// Optional: every page works without this script. It loads as a blocking script in <head>,
// so the theme applies before first paint.
{
  // The key and values MyTuums uses; storage is per origin, so nothing is shared.
  const STORAGE_KEY = "mytuums-ui-theme";
  const root = document.documentElement;
  root.classList.add("js");

  /** The browser colors its own bars with theme-color: the two values of --background. */
  const apply = (isDark: boolean) => {
    root.classList.toggle("dark", isDark);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", isDark ? "#09090b" : "#f7f7f8");
  };

  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage can be blocked; the page then follows the system.
  }
  apply(
    stored === "dark" || (stored !== "light" && matchMedia("(prefers-color-scheme: dark)").matches),
  );

  const toggleTheme = () => {
    const isDark = !root.classList.contains("dark");
    apply(isDark);
    try {
      localStorage.setItem(STORAGE_KEY, isDark ? "dark" : "light");
    } catch {
      // The choice then lasts until the next page.
    }
  };

  /** Shows the rows the server sent hidden, and puts the address where the link leads. */
  const showMore = (link: HTMLAnchorElement) => {
    const rows = document.querySelectorAll<HTMLElement>("[data-more][hidden]");
    for (const row of rows) row.hidden = false;
    history.replaceState(null, "", link.search);
    const language = document.querySelector<HTMLAnchorElement>("a[data-language]");
    if (language) language.search = link.search;
    rows[0]?.focus();
    link.remove();
  };

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-theme-toggle]")) toggleTheme();
    const link = event.target.closest<HTMLAnchorElement>("a[data-show-more]");
    // With a modifier key the link opens elsewhere, as any link does.
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    showMore(link);
  });

  // WCAG 1.4.13: Escape closes a tooltip without moving the pointer or the focus.
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") root.classList.add("tips-closed");
  });
  for (const type of ["pointerover", "focusin"])
    document.addEventListener(type, () => root.classList.remove("tips-closed"));
}
