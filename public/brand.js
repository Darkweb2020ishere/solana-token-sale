// Shared rebrand loader. Every page calls applyBrand() once at startup. It fetches
// /api/brand-config -- which is driven entirely by Vercel environment variables (BRAND_NAME,
// BRAND_TOKEN_SYMBOL, BRAND_SITE_URL, BRAND_X_URL, BRAND_X_HANDLE, BRAND_CONTRACT_ADDRESS, BRAND_THEME,
// BRAND_BG1/BG2/FG/ACCENT/GLOW/GRAD1/GRAD2/LINE) -- and applies the name, links and color theme
// to any element tagged with a matching data-brand attribute. This means a full rebrand (new
// name, contract address, links, new theme colors, even
// flipping from a dark to a light look via BRAND_THEME) only ever needs changing those variables
// in Vercel, plus swapping the logo file itself at /assets/float-logo.jpg in GitHub -- no code
// changes. Falls back to the current FLOAT defaults if the fetch fails.
export async function applyBrand() {
  let brand;
  try { brand = await (await fetch('/api/brand-config')).json(); }
  catch { brand = {}; }

  const name = brand.name || 'FLOAT';
  const tokenSymbol = brand.tokenSymbol || '$FLOAT';
  const siteUrl = brand.siteUrl || 'https://www.floatlaunch.xyz';
  const xUrl = brand.xUrl || 'https://x.com/floatdotxyz';
  const xHandle = brand.xHandle || 'floatdotxyz';
  const pinnedPostUrl = brand.pinnedPostUrl || 'https://x.com/floatdotxyz/status/2115563091723202969';
  const contractAddress = brand.contractAddress || 'Bv1a7cEj5aRnJQhMw4kRQqAFesMSd5LwcDnUzq52BMmr';
  const theme = brand.theme === 'light' ? 'light' : 'dark';
  const colors = brand.colors || {};

  const root = document.documentElement.style;
  // Tells the browser whether to render native form controls, scrollbars etc. as light or dark,
  // so they match the rest of the page instead of staying stuck in a dark-mode look on a light site.
  root.setProperty('color-scheme', theme);
  if (colors.bg1) root.setProperty('--bg1', colors.bg1);
  if (colors.bg2) root.setProperty('--bg2', colors.bg2);
  if (colors.fg) root.setProperty('--fg', colors.fg);
  if (colors.accent) root.setProperty('--accent', colors.accent);
  if (colors.accentInk) root.setProperty('--accent-ink', colors.accentInk);
  if (colors.contrast) root.setProperty('--contrast', colors.contrast);
  if (colors.glow) root.setProperty('--glow', colors.glow);
  if (colors.grad1) root.setProperty('--grad1', colors.grad1);
  if (colors.grad2) root.setProperty('--grad2', colors.grad2);
  // Card backgrounds and muted/secondary text are derived FROM --line in each page's own CSS
  // (via color-mix()), so setting this one variable recolors all of that neutral/structural
  // chrome too, without needing separate variables for each.
  if (colors.line) root.setProperty('--line', colors.line);

  document.querySelectorAll('[data-brand="name"]').forEach((el) => { el.textContent = name; });
  document.querySelectorAll('[data-brand="token-symbol"]').forEach((el) => { el.textContent = tokenSymbol; });
  document.querySelectorAll('[data-brand="home-link"]').forEach((el) => { el.href = siteUrl; });
  document.querySelectorAll('[data-brand="x-link"]').forEach((el) => { el.href = xUrl; });
  document.querySelectorAll('[data-brand="x-handle"]').forEach((el) => { el.textContent = xHandle; });
  document.querySelectorAll('[data-brand="pinned-post-link"]').forEach((el) => { el.href = pinnedPostUrl; });

  return { name, tokenSymbol, siteUrl, xUrl, xHandle, pinnedPostUrl, contractAddress, theme, colors };
}
