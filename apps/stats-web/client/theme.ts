// Optional: without this script every page works and stays dark. It loads as a
// blocking script in <head>, so a stored light theme applies before first paint.
{
  // The key and values MyTuums uses; storage is per origin, so nothing is shared.
  const STORAGE_KEY = "mytuums-ui-theme";
  const root = document.documentElement;
  root.classList.add("js");

  /** The browser colors its own bars with theme-color: the two values of --background. */
  const apply = (isLight: boolean) => {
    root.classList.toggle("light", isLight);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", isLight ? "#ffffff" : "#09090b");
  };

  try {
    if (localStorage.getItem(STORAGE_KEY) === "light") apply(true);
  } catch {
    // Storage can be blocked; the page then stays dark.
  }

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-theme-toggle]")) return;
    const isLight = !root.classList.contains("light");
    apply(isLight);
    try {
      localStorage.setItem(STORAGE_KEY, isLight ? "light" : "dark");
    } catch {
      // The choice then lasts until the next page.
    }
  });
}
