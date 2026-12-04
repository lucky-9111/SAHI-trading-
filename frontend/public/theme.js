// Runs before the app paints so a dark-mode user never sees a white flash. Kept in sync with src/theme.ts.
(function () {
  try {
    var mode = localStorage.getItem("sahi_theme") || "light";
    var dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    if (dark) document.documentElement.classList.add("dark");
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#171717" : "#ffffff");
  } catch (e) { /* private mode: stay light */ }
})();
