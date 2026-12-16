// Loaded in <head>, before the page draws, so there is no flash of the wrong theme.
// The saved choice (light or dark) wins; otherwise follow the system, live.
(() => {
  const system = matchMedia('(prefers-color-scheme: light)');
  const saved = () => { try { return localStorage.sbTheme; } catch { return undefined; } };
  const apply = () => {
    const t = saved(); const theme = t === 'light' || t === 'dark' ? t : system.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    for (const m of document.querySelectorAll('meta[name=theme-color]')) m.content = theme === 'light' ? '#ffffff' : '#000000';
  };
  apply();
  system.addEventListener('change', apply);
  addEventListener('DOMContentLoaded', apply); // theme-color tags come after this script
  window.setTheme = (choice) => {
    try { if (choice === 'light' || choice === 'dark') localStorage.sbTheme = choice; else localStorage.removeItem('sbTheme'); } catch {}
    apply();
  };
  window.themeChoice = () => { const t = saved(); return t === 'light' || t === 'dark' ? t : 'system'; };
})();
