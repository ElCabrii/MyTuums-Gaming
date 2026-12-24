// Optional: without this script every page works and stays dark. It loads as a
// blocking script in <head>, so a stored light theme applies before first paint.
{
  // The key and values MyTuums uses; storage is per origin, so nothing is shared.
  const STORAGE_KEY = "mytuums-ui-theme";
  const root = document.documentElement;
  root.classList.add("js");

  try {
    if (localStorage.getItem(STORAGE_KEY) === "light") root.classList.add("light");
  } catch {
    // Storage can be blocked; the page then stays dark.
  }

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-theme-toggle]")) return;
    const isLight = root.classList.toggle("light");
    try {
      localStorage.setItem(STORAGE_KEY, isLight ? "light" : "dark");
    } catch {
      // The choice then lasts until the next page.
    }
  });
}
