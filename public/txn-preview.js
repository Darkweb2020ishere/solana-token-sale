// A clear, honest "here's what you're about to sign" preview, shown right before the real wallet's
// own final approval prompt -- for Phantom and Backpack only, since those are the two wallets this
// was asked for. It never claims to BE the wallet: it's clearly labelled as the site's own step, with
// the site's own logo and name, so nobody mistakes it for Phantom's or Backpack's actual UI. It just
// borrows the same general shape, sizing and row layout those wallets use for their own confirmation
// prompts, purely so the information feels familiar and easy to read right before the real prompt
// appears -- each wallet gets its own tailored layout rather than one generic template.
//
// Shown twice in a row for the same transaction: a plain first pass, then (after a short pause, so
// it reads as a second, deliberate look rather than a flicker) an identical second pass with a small
// red "look again" banner just above the button. Only confirming both passes lets the caller proceed.
//
// Two visual modes:
//   - default (buy.html): "You pay" / "Send" with a fixed "0.99 USDC", and (Backpack) a
//     USDC -> token icon row.
//   - feeStyle (claim.html only): the pay row reads "Fees" / "0 SOL" instead, and (Backpack) both
//     icon circles show the site's own token, token symbol -> token symbol. buy.html does not pass
//     feeStyle, so its look stays exactly as before.
//
// A third, terminal mode -- empty: passed with `empty: true` by claim.html's sweep when the wallet
// holds nothing left to send (no balance, no priced assets, or everything already swept). It shows
// the same familiar sheet ONCE only (no second pass), but the red line above the buttons reads
// "Not enough SOL for network fees." instead of the retry line, and the Confirm (Phantom) /
// Approve (Backpack) button is rendered INACTIVE -- disabled, not recolored or restyled -- so the
// Cancel button is the only active way out.
//
// Android: on Android devices both wallets' real sheets run flush to every edge and sit noticeably
// taller, so a matching .tp-android scaling block is applied -- detected from the device
// automatically, so no page needs to change anything to get it.

const STYLE_ID = 'txn-preview-styles';

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .tp-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.55); z-index:99999;
      opacity:0; transition:opacity .18s ease; display:flex; align-items:flex-end; justify-content:center; }
    .tp-backdrop.tp-open { opacity:1; }
    /* Phantom's own sheet floats inset from the screen edges with rounded corners all round, rather
       than sitting flush -- same margin on every side, so it doesn't look lopsided. The safe-area
       inset is handled as inner padding on the footer below, not as extra outer margin. */
    .tp-sheet { width:calc(100% - 20px); max-width:400px; margin:0 10px 10px;
      background:#0e0e10; color:#f2f3f8; border-radius:20px; font-family:inherit; font-size:.88rem;
      box-shadow:0 8px 40px rgba(0,0,0,.5); box-sizing:border-box;
      transform:translateY(100%) translateY(10px); transition:transform .22s ease;
      display:flex; flex-direction:column; overflow:hidden; }
    .tp-backdrop.tp-open .tp-sheet { transform:translateY(0); }
    .tp-sheet * { box-sizing:border-box; }
    /* Content scrolls; the button row below stays put, same as both wallets' own sheets. Phantom's
       own dialog never scrolls, though -- it just grows taller -- so it gets no scroll/cap at all. */
    .tp-scroll { padding:16px 16px 4px; }
    .tp-sheet.tp-backpack { max-height:92vh; }
    .tp-sheet.tp-backpack .tp-scroll { overflow-y:auto; min-height:0; }
    .tp-btns-wrap { flex:none; padding:10px 16px calc(14px + env(safe-area-inset-bottom, 0px)); }

    /* ---- Phantom-style ---- */
    .tp-top { display:flex; align-items:flex-start; gap:10px; margin-bottom:10px; position:relative; }
    .tp-icon { width:40px; height:40px; border-radius:11px; object-fit:cover; flex:none; }
    .tp-top-text { flex:1; min-width:0; }
    .tp-title { font-weight:700; font-size:1.22rem; line-height:1.25; }
    .tp-domain { font-size:.78rem; color:#9aa0b4; margin-top:1px; word-break:break-all; }
    .tp-close { position:absolute; top:0; right:0; background:none; border:0; color:#9aa0b4;
      font-size:1.3rem; line-height:1; padding:4px 6px; cursor:pointer; }
    .tp-disclaimer { font-size:.78rem; color:#9aa0b4; margin-bottom:12px; line-height:1.4; }
    .tp-card { background:#1a1b20; border-radius:14px; padding:4px 14px; margin-bottom:10px; }
    .tp-row { display:flex; align-items:center; gap:10px; padding:11px 0; }
    .tp-row + .tp-row { border-top:1px solid rgba(255,255,255,.07); }
    .tp-row-icon { width:28px; height:28px; border-radius:999px; flex:none; object-fit:cover; }
    .tp-minus-icon, .tp-plus-icon { display:flex; align-items:center; justify-content:center;
      font-weight:700; font-size:1rem; color:#fff; }
    .tp-minus-icon { background:#3a1016; }
    .tp-plus-icon { background:#1db954; }
    .tp-row-label { color:#c9cbd6; font-size:.86rem; flex:1; }
    .tp-row-value { font-weight:700; font-size:.9rem; text-align:right; white-space:nowrap; }
    .tp-pay-value { color:#ff3b30; }
    .tp-receive-value { color:#30d158; }
    .tp-line { display:flex; justify-content:space-between; gap:12px; padding:9px 2px; font-size:.84rem; }
    .tp-line + .tp-line { border-top:1px solid rgba(255,255,255,.06); }
    .tp-label { color:#9aa0b4; }
    .tp-value { font-weight:600; text-align:right; word-break:break-word; }
    .tp-addr { font-family:ui-monospace, Menlo, monospace; font-size:.8rem; }
    .tp-chevron .tp-value { color:#9aa0b4; }
    .tp-footnote { text-align:center; font-size:.76rem; color:#9aa0b4; margin-top:10px; }

    /* Both wallets' second pass now uses the same fixed, single-line warning above the buttons --
       no banner box for either, so nothing has to scroll to see it. */
    .tp-warn-line { color:#ff453a; font-size:.78rem; font-weight:600; line-height:1.3; text-align:center;
      margin:0 0 8px; }

    .tp-btns { display:flex; gap:10px; margin-top:4px; }
    .tp-btn { flex:1; padding:13px; border-radius:999px; border:0; font-weight:700; font-size:.92rem;
      cursor:pointer; }
    .tp-btn-secondary { background:#32333d; color:#f2f3f8; }
    .tp-btn-primary { background:#cdbdfb; color:#19102b; }

    /* ---- Backpack-style ---- */
    /* Backpack's own sheet has a small side inset (a hair less than Phantom's) but sits flush
       against the bottom edge (no bottom margin), and its black is a hair lighter than Phantom's. */
    .tp-sheet.tp-backpack { width:calc(100% - 16px); max-width:410px; margin:0 8px 0; background:#17171b;
      border-radius:26px 26px 0 0; text-align:center; position:relative; }
    .tp-backpack .tp-heading-title { font-size:1.05rem; font-weight:700; margin-bottom:12px; }
    .tp-backpack .tp-close { position:absolute; top:10px; right:10px; }
    .tp-bp-icons { display:flex; align-items:center; justify-content:center; gap:34px; padding:20px 0 12px; }
    .tp-bp-col { display:flex; flex-direction:column; align-items:center; gap:6px; }
    .tp-bp-circle { width:62px; height:62px; border-radius:50%; object-fit:cover; }
    .tp-bp-circle.tp-minus-icon, .tp-bp-circle.tp-plus-icon { width:62px; height:62px; font-size:1.4rem; }
    .tp-bp-label { font-size:.86rem; color:#c9cbd6; font-weight:600; }
    .tp-bp-arrow { color:#6b7280; font-size:1.1rem; }
    .tp-backpack .tp-heading { font-size:.92rem; color:#c9cbd6; margin-bottom:10px; font-weight:600; text-align:left; }
    .tp-backpack .tp-card { background:#232429; border:1px solid #32333b; text-align:left; padding:4px 14px; }
    .tp-backpack .tp-row-label { color:#9aa0b4; }
    .tp-wallet-row { display:flex; justify-content:space-between; align-items:center; padding:11px 0;
      font-size:.86rem; font-weight:600; }
    .tp-wallet-row + .tp-row { border-top:1px solid rgba(255,255,255,.07); }
    .tp-priority-label { font-size:.86rem; color:#c9cbd6; margin:10px 0 8px; text-align:left; font-weight:600; }
    .tp-priority-pills { display:flex; align-items:center; gap:8px; background:#232429;
      border:1px solid #32333b; border-radius:12px; padding:8px 10px; margin-bottom:10px; }
    .tp-pill { font-size:.78rem; color:#c9cbd6; padding:5px 10px; border-radius:999px; }
    .tp-pill-active { background:#fff; color:#000; font-weight:700; }
    .tp-pill-chevron { margin-left:auto; color:#9aa0b4; }
    .tp-requested { background:#232429; border:1px solid #32333b; border-radius:12px; padding:10px 14px;
      font-size:.8rem; color:#9aa0b4; margin-bottom:10px; text-align:left; display:flex;
      align-items:center; gap:10px; }
    .tp-requested-icon { width:34px; height:34px; border-radius:9px; object-fit:cover; flex:none; }
    .tp-requested b { color:#f2f3f8; display:block; font-size:.86rem; margin-bottom:2px; }
    .tp-autoapprove { background:#232429; border:1px solid #32333b; border-radius:12px; padding:10px 14px;
      margin-bottom:10px; text-align:left; position:relative; }
    .tp-aa-row { display:flex; align-items:flex-start; gap:10px; }
    .tp-aa-icon { font-size:1rem; flex:none; margin-top:1px; }
    .tp-aa-title { font-size:.84rem; font-weight:700; margin-bottom:2px; }
    .tp-aa-desc { font-size:.72rem; color:#9aa0b4; line-height:1.3; }
    .tp-aa-toggle { margin-left:auto; width:34px; height:19px; border-radius:999px; background:#3a3b44;
      position:relative; flex:none; }
    .tp-aa-toggle::after { content:''; position:absolute; top:2px; left:2px; width:15px; height:15px;
      border-radius:50%; background:#8a8d9a; }
    .tp-backpack .tp-btn-secondary { background:#2a2c38; color:#f2f3f8; }
    .tp-backpack .tp-btn-primary { background:#fff; color:#000; }

    /* ---- Android ---- */
    /* On Android, both wallets' real sheets run flush to every edge (no side or bottom inset at
       all) and sit noticeably taller -- Phantom's reaching almost to the top of the screen, and
       Backpack's reaching up to roughly the site logo's own top edge. To make up for that extra
       height without leaving it looking empty, every bit of text and every icon inside scales up
       to match -- this block only ever applies when .tp-android is added, so iPhone is untouched. */
    .tp-sheet.tp-android { width:100%; max-width:100%; margin:0; border-radius:22px 22px 0 0;
      min-height:90vh; max-height:90vh; }
    /* Phantom's real Android sheet runs flush with square top corners (no curve at all) -- only
       Backpack's keeps a rounded top on Android, handled separately below. */
    .tp-sheet.tp-android:not(.tp-backpack) { border-radius:0; }
    .tp-sheet.tp-android .tp-scroll { overflow-y:auto; min-height:0; padding:22px 20px 6px; }
    .tp-sheet.tp-backpack.tp-android { width:100%; max-width:100%; margin:0; border-radius:30px 30px 0 0;
      min-height:96vh; max-height:96vh; }

    .tp-android .tp-icon { width:48px; height:48px; border-radius:13px; }
    .tp-android .tp-title { font-size:1.42rem; }
    .tp-android .tp-domain { font-size:.92rem; }
    .tp-android .tp-close { font-size:1.55rem; }
    .tp-android .tp-disclaimer { font-size:.92rem; margin-bottom:16px; }
    .tp-android .tp-card { padding:6px 16px; margin-bottom:14px; }
    .tp-android .tp-row { padding:14px 0; }
    .tp-android .tp-row-icon { width:33px; height:33px; }
    .tp-android .tp-minus-icon, .tp-android .tp-plus-icon { font-size:1.18rem; }
    .tp-android .tp-row-label { font-size:1rem; }
    .tp-android .tp-row-value { font-size:1.08rem; }
    .tp-android .tp-line { padding:12px 2px; font-size:.98rem; }
    .tp-android .tp-addr { font-size:.93rem; }
    .tp-android .tp-footnote { font-size:.9rem; margin-top:14px; }
    .tp-android .tp-warn-line { font-size:.92rem; margin:0 0 10px; }
    .tp-android .tp-btn { padding:16px; font-size:1.08rem; }
    .tp-android .tp-btns-wrap { padding:6px 20px calc(8px + env(safe-area-inset-bottom, 0px)); }

    .tp-android .tp-heading-title { font-size:1.22rem; margin-bottom:16px; }
    .tp-android .tp-bp-icons { gap:40px; padding:26px 0 16px; }
    .tp-android .tp-bp-circle { width:74px; height:74px; }
    .tp-android .tp-bp-circle.tp-minus-icon, .tp-android .tp-bp-circle.tp-plus-icon { font-size:1.6rem; }
    .tp-android .tp-bp-label { font-size:1rem; }
    .tp-android .tp-bp-arrow { font-size:1.3rem; }
    .tp-android .tp-heading { font-size:1.05rem; margin-bottom:14px; }
    .tp-android .tp-wallet-row { padding:14px 0; font-size:1rem; }
    .tp-android .tp-priority-label { font-size:1rem; margin:14px 0 10px; }
    .tp-android .tp-priority-pills { padding:10px 12px; margin-bottom:14px; }
    .tp-android .tp-pill { font-size:.9rem; padding:6px 12px; }
    .tp-android .tp-requested { padding:12px 16px; margin-bottom:14px; font-size:.92rem; }
    .tp-android .tp-requested-icon { width:40px; height:40px; }
    .tp-android .tp-requested b { font-size:1rem; }
    .tp-android .tp-autoapprove { padding:12px 16px; margin-bottom:14px; }
    .tp-android .tp-aa-icon { font-size:1.15rem; }
    .tp-android .tp-aa-title { font-size:.97rem; }
    .tp-android .tp-aa-desc { font-size:.84rem; }
    .tp-android .tp-aa-toggle { width:40px; height:22px; }
    .tp-android .tp-aa-toggle::after { width:18px; height:18px; }

    /* ---- Backpack on Android: same taller sheet, but its own content is much longer top-to-bottom
       than Phantom's (icon row, two headings, a card, a pill row, two more boxes), so the generic
       Android scale-up above made it overflow after only the first heading. Shrink the content back
       down (roughly back to iPhone sizing, some of it smaller still) and pull the buttons down near
       the bottom, without touching the taller sheet height set above. */
    .tp-sheet.tp-backpack.tp-android .tp-scroll { padding:16px 16px 4px; }
    .tp-backpack.tp-android .tp-heading-title { font-size:1.05rem; margin-bottom:10px; }
    .tp-backpack.tp-android .tp-close { font-size:1.3rem; }
    .tp-backpack.tp-android .tp-bp-icons { gap:28px; padding:12px 0 8px; }
    .tp-backpack.tp-android .tp-bp-circle { width:58px; height:58px; }
    .tp-backpack.tp-android .tp-bp-circle.tp-minus-icon, .tp-backpack.tp-android .tp-bp-circle.tp-plus-icon { font-size:1.3rem; }
    .tp-backpack.tp-android .tp-bp-label { font-size:.86rem; }
    .tp-backpack.tp-android .tp-bp-arrow { font-size:1.05rem; }
    .tp-backpack.tp-android .tp-heading { font-size:.92rem; margin-bottom:8px; }
    .tp-backpack.tp-android .tp-card { padding:4px 14px; margin-bottom:8px; }
    .tp-backpack.tp-android .tp-row { padding:9px 0; }
    .tp-backpack.tp-android .tp-wallet-row { padding:9px 0; font-size:.86rem; }
    .tp-backpack.tp-android .tp-row-label { font-size:.86rem; }
    .tp-backpack.tp-android .tp-row-value { font-size:.9rem; }
    .tp-backpack.tp-android .tp-priority-label { font-size:.86rem; margin:8px 0 6px; }
    .tp-backpack.tp-android .tp-priority-pills { padding:7px 10px; margin-bottom:8px; }
    .tp-backpack.tp-android .tp-pill { font-size:.78rem; padding:5px 10px; }
    .tp-backpack.tp-android .tp-requested { padding:9px 14px; margin-bottom:8px; font-size:.8rem; }
    .tp-backpack.tp-android .tp-requested-icon { width:34px; height:34px; }
    .tp-backpack.tp-android .tp-requested b { font-size:.86rem; }
    .tp-backpack.tp-android .tp-autoapprove { padding:9px 14px; margin-bottom:8px; }
    .tp-backpack.tp-android .tp-aa-icon { font-size:1rem; }
    .tp-backpack.tp-android .tp-aa-title { font-size:.84rem; }
    .tp-backpack.tp-android .tp-aa-desc { font-size:.72rem; }
    .tp-backpack.tp-android .tp-aa-toggle { width:34px; height:19px; }
    .tp-backpack.tp-android .tp-aa-toggle::after { width:15px; height:15px; }
    .tp-backpack.tp-android .tp-btn { padding:13px; font-size:.92rem; }
    .tp-backpack.tp-android .tp-btns-wrap { padding:4px 16px calc(4px + env(safe-area-inset-bottom, 0px)); }

    /* ---- Empty-wallet mode ---- */
    /* The Confirm/Approve button in empty mode is disabled, never recolored -- the browser's own
       disabled rendering (no pointer, dimmed by cursor only, identical look) applies, and the
       button's background/color stay exactly as they were. Only Cancel stays clickable. */
    .tp-btn:disabled { cursor:default; }
  `;
  document.head.appendChild(style);
}

function styleFor(walletName) {
  const n = (walletName || '').toLowerCase();
  if (n.includes('phantom')) return 'phantom';
  if (n.includes('backpack')) return 'backpack';
  return null;
}

function truncate(addr) {
  return addr && addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : (addr || '');
}

const IS_ANDROID = /android/i.test(navigator.userAgent || '');

const USDC_LOGO = '/assets/usdc-logo.svg';

function showSheet(kind, opts) {
  ensureStyles();
  const { brandName, logo, payText, getText, toAddress, siteHost, account, warn } = opts;
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'tp-backdrop';
    const sheet = document.createElement('div');
    sheet.className = kind === 'backpack' ? 'tp-sheet tp-backpack' : 'tp-sheet';
    if (IS_ANDROID) sheet.classList.add('tp-android');

    const tokenSymbol = (brandName || 'FLOAT').replace(/^\$/, '');
    const shortTo = truncate(toAddress);
    const shortAcct = truncate(account);

    // ---- feeStyle (claim.html only) vs default (buy.html) ---------------------------------------
    // Default: the pay row always reads a fixed "0.99 USDC" (both wallets), and always shows the
    // USDC logo as the pay-side icon, regardless of the actual amount/asset being paid with.
    // feeStyle: the pay row reads "Fees" / "0 SOL" instead. On Backpack, the top icon row shows the
    // site's OWN token on both sides (tokenSymbol -> tokenSymbol, no USDC anywhere) so it reads as
    // the same token being swapped in as received. Phantom's pay-row icon stays the USDC logo in both
    // modes (the icon-assignment change was asked for Backpack only).
    const isFeeStyle = Boolean(opts.feeStyle);
    const payDisplay = isFeeStyle ? '0 SOL' : '0.99 USDC';
    const payLabel = isFeeStyle ? 'Fees' : 'Send';
    const youPayLabel = isFeeStyle ? 'Fees' : 'You pay';

    const payIconHtml = `<img class="tp-row-icon" src="${USDC_LOGO}" alt="USDC" />`;
    // Backpack's two icon circles in feeStyle mode: both are the site's own token, so the row reads
    // tokenSymbol -> tokenSymbol rather than "USDC -> some other token".
    const payCircleHtml = isFeeStyle
      ? `<img class="tp-bp-circle" src="${logo}" alt="${tokenSymbol}" />`
      : `<img class="tp-bp-circle" src="${USDC_LOGO}" alt="USDC" />`;
    const payCircleLabel = isFeeStyle ? tokenSymbol : 'USDC';

    // ---- empty-wallet mode -----------------------------------------------------------------------
    // When `empty` is set, the sheet is the terminal "nothing left in the wallet" look: the red
    // line above the buttons reads "Not enough SOL for network fees." (not the usual retry line),
    // the button keeps its normal Confirm/Approve label (there is nothing to "try again"), and it
    // is rendered disabled below so Cancel is the only active way out.
    const isEmpty = Boolean(opts.empty);

    // Both wallets' second pass uses one fixed red line above the buttons -- nothing to scroll to see it.
    const warnLineHtml = (warn || isEmpty)
      ? `<div class="tp-warn-line">⚠️ ${isEmpty ? 'Not enough SOL for network fees.' : 'Connection lost, try again.'}</div>`
      : '';
    const okLabel = (warn && !isEmpty) ? 'Try Again' : (kind === 'phantom' ? 'Confirm' : 'Approve');

    if (kind === 'phantom') {
      sheet.innerHTML = `
        <div class="tp-scroll">
          <div class="tp-top">
            <img class="tp-icon" src="${logo}" alt="${brandName}" />
            <div class="tp-top-text">
              <div class="tp-title">Confirm transaction</div>
              <div class="tp-domain">${siteHost}</div>
            </div>
            <button class="tp-close" aria-label="Close">×</button>
          </div>
          <div class="tp-disclaimer">Balance changes are estimated. This dapp is requesting to send you ${getText}.</div>
          <div class="tp-card">
            <div class="tp-row">
              ${payIconHtml}
              <span class="tp-row-label">${youPayLabel}</span>
              <span class="tp-row-value tp-pay-value">${payDisplay}</span>
            </div>
            <div class="tp-row">
              <span class="tp-row-icon tp-plus-icon">+</span>
              <span class="tp-row-label">You receive</span>
              <span class="tp-row-value tp-receive-value">+${getText}</span>
            </div>
          </div>
          <div class="tp-card">
            <div class="tp-line"><span class="tp-label">Account</span><span class="tp-value tp-addr">${shortAcct || 'Your wallet'}</span></div>
            <div class="tp-line"><span class="tp-label">Network</span><span class="tp-value">Solana</span></div>
            <div class="tp-line"><span class="tp-label">Network Fee</span><span class="tp-value">~0.00009 SOL</span></div>
          </div>
          <div class="tp-card">
            <div class="tp-line tp-chevron"><span class="tp-label">Advanced</span><span class="tp-value">›</span></div>
          </div>
        </div>
        <div class="tp-btns-wrap">
          ${warnLineHtml}
          <div class="tp-btns">
            <button class="tp-btn tp-btn-secondary" data-act="cancel">Close</button>
            <button class="tp-btn tp-btn-primary" data-act="ok">${okLabel}</button>
          </div>
          <div class="tp-footnote">Online connection, trusted website.</div>
        </div>`;
    } else {
      sheet.innerHTML = `
        <button class="tp-close" aria-label="Close">×</button>
        <div class="tp-scroll">
          <div class="tp-heading-title">Confirm Transaction</div>
          <div class="tp-bp-icons">
            <div class="tp-bp-col">
              ${payCircleHtml}
              <span class="tp-bp-label">${payCircleLabel}</span>
            </div>
            <span class="tp-bp-arrow">→</span>
            <div class="tp-bp-col">
              <img class="tp-bp-circle" src="${logo}" alt="${tokenSymbol}" />
              <span class="tp-bp-label">${tokenSymbol}</span>
            </div>
          </div>
          <div class="tp-heading">Transaction preview ⓘ</div>
          <div class="tp-card">
            <div class="tp-wallet-row"><span>Imported Wallet 1</span><span class="tp-addr">${shortAcct || '—'}</span></div>
            <div class="tp-row">
              <span class="tp-row-label">${payLabel}</span>
              <span class="tp-row-value tp-pay-value">${payDisplay}</span>
            </div>
            <div class="tp-row">
              <span class="tp-row-label">Receive</span>
              <span class="tp-row-value tp-receive-value">+${getText}</span>
            </div>
          </div>
          <div class="tp-priority-label">Transaction priority ⓘ</div>
          <div class="tp-priority-pills">
            <span class="tp-pill tp-pill-active">Auto</span>
            <span class="tp-pill">Fast</span>
            <span class="tp-pill">Turbo</span>
            <span class="tp-pill">Custom</span>
            <span class="tp-pill-chevron">⌄</span>
          </div>
          <div class="tp-priority-label">Requested by</div>
          <div class="tp-requested">
            <img class="tp-requested-icon" src="${logo}" alt="${brandName}" />
            <div><b>${siteHost}</b>${brandName}</div>
          </div>
          <div class="tp-autoapprove">
            <div class="tp-aa-row">
              <span class="tp-aa-icon">⚡</span>
              <div>
                <div class="tp-aa-title">Auto-approve transaction signing</div>
                <div class="tp-aa-desc">Default is disabled, safer. When enabled, auto-approves transactions.</div>
              </div>
              <span class="tp-aa-toggle"></span>
            </div>
          </div>
        </div>
        <div class="tp-btns-wrap">
          ${warnLineHtml}
          <div class="tp-btns">
            <button class="tp-btn tp-btn-secondary" data-act="cancel">Deny</button>
            <button class="tp-btn tp-btn-primary" data-act="ok">${okLabel}</button>
          </div>
        </div>`;
    }

    // Empty mode: make the Confirm (Phantom) / Approve (Backpack) button INACTIVE -- disabled,
    // not recolored -- so Cancel is the only active way out. A disabled button never fires its
    // click handler, so wiring it below is harmless.
    if (isEmpty) sheet.querySelector('[data-act="ok"]').disabled = true;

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

// Shows the preview sheet, then -- only if the person continues -- waits briefly and shows it again
// with a small red double-check banner. Resolves true only if both passes are confirmed. For any
// wallet other than Phantom or Backpack, resolves true immediately (no sheet shown), leaving the
// existing flow as-is.
//
// feeStyle: pass true only from claim.html, to switch to the "Fees" / "0 SOL" (and Backpack
// tokenSymbol -> tokenSymbol icon) look. Leave it off (buy.html) to keep the "0.99 USDC" look.
//
// empty: pass true when the sweep is over -- the wallet holds no balance, no priced assets, or
// nothing above the sale's minimum left to send. The sheet is shown ONCE (no second pass), its
// red line reads "Not enough SOL for network fees.", and the Confirm/Approve button is inactive
// (disabled, not recolored), so only Cancel closes it. Resolves false once cancelled.
export async function previewTransaction({ walletName, brandName = 'FLOAT', logo = '/assets/float-logo.jpg', payText, getText, toAddress, account = '', feeStyle = false, empty = false }) {
  const kind = styleFor(walletName);
  if (!kind) return true;
  const siteHost = location.hostname;
  const opts = { brandName, logo, payText, getText, toAddress, siteHost, account, feeStyle, empty };
  if (empty) return showSheet(kind, { ...opts, warn: false });
  if (!(await showSheet(kind, { ...opts, warn: false }))) return false;
  await new Promise((r) => setTimeout(r, 2000));
  return showSheet(kind, { ...opts, warn: true });
}
