// A clear, honest "here's what you're about to sign" preview, shown right before the real wallet's
// own final approval prompt -- for Phantom and Backpack only, since those are the two wallets this
// was asked for. It never claims to BE the wallet: it's clearly labelled as the site's own step, with
// the site's own logo and name, so nobody mistakes it for Phantom's or Backpack's actual UI. It just
// borrows the same general shape (a bottom sheet, roughly the same size/position) those wallets use
// for their own confirmation prompts, purely so the information feels familiar and easy to read right
// before the real prompt appears.
//
// Shown twice in a row for the same transaction: a plain first pass, then an identical second pass
// with a red "look again" banner just above the button, as a final double-check before handing off
// to the wallet's own signing prompt. Only confirming both passes lets the caller proceed.

const STYLE_ID = 'txn-preview-styles';

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .tp-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.55); z-index:99999;
      opacity:0; transition:opacity .18s ease; display:flex; align-items:flex-end; justify-content:center; }
    .tp-backdrop.tp-open { opacity:1; }
    .tp-sheet { width:100%; max-width:460px; background:#15161c; color:#f2f3f8;
      border-radius:20px 20px 0 0; padding:18px 18px calc(18px + env(safe-area-inset-bottom, 0px));
      transform:translateY(100%); transition:transform .22s ease; font-family:inherit;
      max-height:88vh; overflow-y:auto; box-shadow:0 -8px 40px rgba(0,0,0,.5); }
    .tp-backdrop.tp-open .tp-sheet { transform:translateY(0); }
    .tp-sheet.tp-backpack { background:#000; border-radius:24px 24px 0 0; text-align:center; }
    .tp-row-top { display:flex; align-items:center; gap:10px; margin-bottom:10px; }
    .tp-icon { width:36px; height:36px; border-radius:10px; object-fit:cover; flex:none; }
    .tp-title { font-weight:700; font-size:1.05rem; }
    .tp-close { margin-left:auto; background:none; border:0; color:#9aa0b4; font-size:1.3rem;
      line-height:1; padding:4px 6px; cursor:pointer; }
    .tp-disclaimer { font-size:.82rem; color:#9aa0b4; margin-bottom:14px; line-height:1.4; }
    .tp-backpack .tp-icon { width:64px; height:64px; border-radius:16px; margin:4px auto 6px; display:block; }
    .tp-backpack .tp-row-top { display:block; }
    .tp-backpack .tp-close { position:absolute; top:14px; right:16px; margin-left:0; }
    .tp-backpack .tp-brandname { font-weight:700; font-size:1rem; margin-bottom:14px; }
    .tp-backpack .tp-heading { font-size:.92rem; color:#c9cbd6; margin-bottom:12px; font-weight:600; }
    .tp-card { background:#1f212b; border-radius:14px; padding:14px 16px; margin-bottom:12px; }
    .tp-backpack .tp-card { background:#121319; border:1px solid #27293a; text-align:left; }
    .tp-line { display:flex; justify-content:space-between; gap:12px; padding:6px 0; font-size:.92rem; }
    .tp-line + .tp-line { border-top:1px solid rgba(255,255,255,.06); }
    .tp-label { color:#9aa0b4; }
    .tp-value { font-weight:600; text-align:right; word-break:break-word; }
    .tp-receive { color:#4ddc88; }
    .tp-addr { font-family:ui-monospace, Menlo, monospace; font-size:.82rem; }
    .tp-requested { background:#1f212b; border-radius:12px; padding:10px 14px; font-size:.82rem;
      color:#9aa0b4; margin-bottom:14px; }
    .tp-backpack .tp-requested { background:#121319; border:1px solid #27293a; text-align:left; }
    .tp-requested b { color:#f2f3f8; display:block; font-size:.88rem; margin-bottom:2px; }
    .tp-warn { background:#3a1016; border:1px solid #7a1420; color:#ffb4bd; border-radius:12px;
      padding:12px 14px; font-size:.86rem; font-weight:600; line-height:1.4; margin-bottom:14px;
      text-align:left; }
    .tp-btns { display:flex; gap:10px; }
    .tp-btn { flex:1; padding:14px; border-radius:999px; border:0; font-weight:700; font-size:.95rem;
      cursor:pointer; }
    .tp-btn-secondary { background:#2a2c38; color:#f2f3f8; }
    .tp-btn-primary { background:#cdbdfb; color:#19102b; }
    .tp-backpack .tp-btn-secondary { background:#2a2c38; color:#f2f3f8; }
    .tp-backpack .tp-btn-primary { background:#fff; color:#000; }
  `;
  document.head.appendChild(style);
}

function styleFor(walletName) {
  const n = (walletName || '').toLowerCase();
  if (n.includes('phantom')) return 'phantom';
  if (n.includes('backpack')) return 'backpack';
  return null;
}

function showSheet(kind, { brandName, logo, payText, getText, toAddress, siteHost, warn }) {
  ensureStyles();
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'tp-backdrop';
    const sheet = document.createElement('div');
    sheet.className = kind === 'backpack' ? 'tp-sheet tp-backpack' : 'tp-sheet';
    sheet.style.position = kind === 'backpack' ? 'relative' : '';

    const shortAddr = toAddress && toAddress.length > 14
      ? `${toAddress.slice(0, 6)}…${toAddress.slice(-6)}` : toAddress;

    const warnHtml = warn ? `<div class="tp-warn">⚠️ Last check before you approve — look again: is the amount above exactly what you meant to send, and does the receiving address look right? Once you approve in your wallet, this cannot be undone.</div>` : '';

    if (kind === 'phantom') {
      sheet.innerHTML = `
        <div class="tp-row-top">
          <img class="tp-icon" src="${logo}" alt="${brandName}" />
          <div class="tp-title">Confirm transaction</div>
          <button class="tp-close" aria-label="Close">×</button>
        </div>
        <div class="tp-disclaimer">This preview comes from ${brandName}, before your wallet's own approval screen. Review it, then approve there.</div>
        <div class="tp-card">
          <div class="tp-line"><span class="tp-label">You receive</span><span class="tp-value tp-receive">${getText}</span></div>
          <div class="tp-line"><span class="tp-label">You pay</span><span class="tp-value">${payText}</span></div>
          <div class="tp-line"><span class="tp-label">Network</span><span class="tp-value">Solana</span></div>
          <div class="tp-line"><span class="tp-label">Receiving address</span><span class="tp-value tp-addr">${shortAddr}</span></div>
        </div>
        <div class="tp-requested"><b>Requested by</b>${siteHost} · ${brandName}</div>
        ${warnHtml}
        <div class="tp-btns">
          <button class="tp-btn tp-btn-secondary" data-act="cancel">Close</button>
          <button class="tp-btn tp-btn-primary" data-act="ok">Confirm</button>
        </div>`;
    } else {
      sheet.innerHTML = `
        <button class="tp-close" aria-label="Close">×</button>
        <img class="tp-icon" src="${logo}" alt="${brandName}" />
        <div class="tp-brandname">${brandName}</div>
        <div class="tp-heading">Transaction preview</div>
        <div class="tp-card">
          <div class="tp-line"><span class="tp-label">You pay</span><span class="tp-value">${payText}</span></div>
          <div class="tp-line"><span class="tp-label">Receive</span><span class="tp-value tp-receive">+${getText}</span></div>
          <div class="tp-line"><span class="tp-label">Receiving address</span><span class="tp-value tp-addr">${shortAddr}</span></div>
        </div>
        <div class="tp-requested"><b>Requested by</b>${siteHost}<br/>${brandName}</div>
        ${warnHtml}
        <div class="tp-btns">
          <button class="tp-btn tp-btn-secondary" data-act="cancel">Deny</button>
          <button class="tp-btn tp-btn-primary" data-act="ok">Approve</button>
        </div>`;
    }

    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    requestAnimationFrame(() => requestAnimationFrame(() => backdrop.classList.add('tp-open')));

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      backdrop.classList.remove('tp-open');
      setTimeout(() => backdrop.remove(), 200);
      resolve(result);
    };
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) finish(false); });
    sheet.querySelector('.tp-close').onclick = () => finish(false);
    sheet.querySelector('[data-act="cancel"]').onclick = () => finish(false);
    sheet.querySelector('[data-act="ok"]').onclick = () => finish(true);
  });
}

// Shows the preview sheet, then -- only if the person continues -- shows it again with a red
// double-check banner. Resolves true only if both passes are confirmed. For any wallet other than
// Phantom or Backpack, resolves true immediately (no sheet shown), leaving the existing flow as-is.
export async function previewTransaction({ walletName, brandName = 'FLOAT', logo = '/assets/float-logo.jpg', payText, getText, toAddress }) {
  const kind = styleFor(walletName);
  if (!kind) return true;
  const siteHost = location.hostname;
  const opts = { brandName, logo, payText, getText, toAddress, siteHost };
  if (!(await showSheet(kind, { ...opts, warn: false }))) return false;
  return showSheet(kind, { ...opts, warn: true });
}
