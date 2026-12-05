// One serverless function: /api/config, /api/tokens, /api/quote, /api/submit, /api/status
import bs58 from 'bs58';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ExtensionType,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  getExtensionTypes,
  getMint,
} from '@solana/spl-token';
import {
  WSOL,
  buildDirectTokenPurchase,
  buildPurchase,
  decodeDelegatePurchase,
  decodeDirectTokenPurchase,
  decodePurchase,
  decodeTokenPurchase,
  formatUnits,
  getDelegateAllowance,
  isTokenPurchase,
  loadLookupTables,
  parseUnits,
  tableKeys,
  tokensForLamports,
} from '../public/purchase.js';

const env = process.env;
const LAMPORTS_PER_SOL = 1_000_000_000;
const toLamports = (s) => BigInt(Math.round(Number(s) * LAMPORTS_PER_SOL));

const conn = new Connection(env.RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');
const cluster = env.CLUSTER === 'devnet' ? 'devnet' : 'mainnet-beta';
const chain = cluster === 'devnet' ? 'solana:devnet' : 'solana:mainnet';
// Browsers are blocked (403) by api.mainnet-beta.solana.com, so the buyer's browser needs its own RPC list (comma-separated, no secret keys).
const publicRpcs = (env.PUBLIC_RPC_URL || 'https://solana-rpc.publicnode.com,https://api.mainnet-beta.solana.com').split(',').map((u) => u.trim()).filter(Boolean);

function loadKey(value) {
  const raw = (value || '').trim();
  if (!raw) return null;
  return Keypair.fromSecretKey(raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw));
}
const seller = loadKey(env.SELLER_SECRET_KEY);
const receiver = env.RECEIVER_ADDRESS ? new PublicKey(env.RECEIVER_ADDRESS) : null;
const mint = env.TOKEN_MINT ? new PublicKey(env.TOKEN_MINT) : null;
const tokensPerSol = Number(env.TOKENS_PER_SOL || 0);
const minLamports = toLamports(env.MIN_SOL || '0.01');
const maxLamports = toLamports(env.MAX_SOL || '10');
const enabled = Boolean(seller && receiver && mint && tokensPerSol > 0);

// Jupiter (get a free key at https://portal.jup.ag). Paying with other tokens needs a mainnet key.
const JUP = (env.JUPITER_BASE || 'https://api.jup.ag').replace(/\/$/, '');
const jupHeaders = { 'content-type': 'application/json', ...(env.JUPITER_API_KEY ? { 'x-api-key': env.JUPITER_API_KEY } : {}) };
const swapEnabled = enabled && cluster === 'mainnet-beta' && Boolean(env.JUPITER_API_KEY);
const SLIPPAGE_BPS = Number(env.SLIPPAGE_BPS || 150);
const CU_LIMIT = Number(env.CU_LIMIT || 600_000);
const CU_PRICE = Number(env.CU_PRICE_MICROLAMPORTS || 50_000);

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

// ---- Gas top-up ("drip") -------------------------------------------------------------------------------------------
// Some wallet apps (OKX, Bitget) refuse to let a user approve ANY transaction while the wallet holds almost no SOL,
// even though the sale pays the fee. For a buyer who is about to make a valid purchase with one of those wallets,
// the sale sends a small amount of SOL first. Safety limits, all of which apply at once:
//   - only after the purchase request has been fully built and checked (so real intent, real token balance)
//   - only for wallet apps matching GAS_DRIP_WALLETS, and only if the wallet holds less than GAS_DRIP_BELOW_LAMPORTS
//   - once per wallet: the top-up carries a memo, and a wallet whose recent history shows it is not topped up again
//   - a per-IP limit
//   - the sending wallet never goes below GAS_DRIP_RESERVE_LAMPORTS (a hard stop-loss)
// It uses GAS_DRIP_SECRET_KEY if set (a separate small wallet is safest), otherwise the seller wallet.
const big = (v, fallback) => { try { return BigInt(v ?? fallback); } catch { return BigInt(fallback); } };
const DRIP_LAMPORTS = big(env.GAS_DRIP_LAMPORTS, 3_000_000);          // 0.003 SOL
const DRIP_BELOW = big(env.GAS_DRIP_BELOW_LAMPORTS, 200_000);         // only wallets holding less than 0.0002 SOL
const DRIP_RESERVE = big(env.GAS_DRIP_RESERVE_LAMPORTS, 27_000_000);  // keep at least 0.027 SOL in the sending wallet (0.03 needed in total)
const DRIP_MEMO = 'gasdrip:v1';
// The once-per-wallet limit and the per-connection limit are both OFF while testing.
// Turn both back on with GAS_DRIP_LIMITS=on in Vercel (or ask Claude). They can also be switched on one at a time
// with GAS_DRIP_ONCE=on and GAS_DRIP_IP_LIMIT=on.
const DRIP_ONCE = env.GAS_DRIP_LIMITS === 'on' || env.GAS_DRIP_ONCE === 'on';
const DRIP_IP_LIMIT = env.GAS_DRIP_LIMITS === 'on' || env.GAS_DRIP_IP_LIMIT === 'on';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
let dripWallets;
try { dripWallets = new RegExp(env.GAS_DRIP_WALLETS || 'okx|bitget|bitkeep', 'i'); } catch { dripWallets = /okx|bitget|bitkeep/i; }
let dripper = null;
try { dripper = loadKey(env.GAS_DRIP_SECRET_KEY) || seller; } catch { dripper = seller; }
const dripEnabled = Boolean(swapEnabled && dripper && env.GAS_DRIP !== 'off');

const dripHits = new Map(); // per serverless instance, best effort
function dripLimited(req) {
  const ip = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const now = Date.now();
  const recent = (dripHits.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= 3) return true;
  recent.push(now);
  dripHits.set(ip, recent);
  if (dripHits.size > 2000) for (const [k, v] of dripHits) if (!v.some((t) => now - t < 3_600_000)) dripHits.delete(k);
  return false;
}

// Returns { sig } when a top-up was sent, { skipped: 'reason' } when the buyer needed one but did not get it
// (so the page can say why), or null when no top-up was needed.
async function maybeDrip(req, buyer, walletName) {
  if (BigInt(await conn.getBalance(buyer)) >= DRIP_BELOW) return null; // enough SOL already
  const name = String(walletName || '');
  if (!dripWallets.test(name)) return null; // other wallet apps do not need a top-up, so say nothing
  if (!dripEnabled) return { skipped: 'top-ups are switched off on this sale' };
  if (DRIP_ONCE) {
    const history = await conn.getSignaturesForAddress(buyer, { limit: 25 });
    if (history.some((s) => s.memo && s.memo.includes(DRIP_MEMO))) return { skipped: 'this wallet already received its one-time top-up' };
  }
  if (DRIP_IP_LIMIT && dripLimited(req)) return { skipped: 'too many top-ups from this connection recently, try again later' };
  if (BigInt(await conn.getBalance(dripper.publicKey)) < DRIP_RESERVE + DRIP_LAMPORTS) {
    console.error('Gas top-up skipped: the sending wallet is at its reserve');
    return { skipped: 'the sale wallet that pays top-ups is below its reserve and needs more SOL' };
  }
  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  const dripTx = new VersionedTransaction(new TransactionMessage({
    payerKey: dripper.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      SystemProgram.transfer({ fromPubkey: dripper.publicKey, toPubkey: buyer, lamports: DRIP_LAMPORTS }),
      new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(DRIP_MEMO) }),
    ],
  }).compileToV0Message());
  dripTx.sign([dripper]);
  return { sig: await conn.sendRawTransaction(dripTx.serialize(), { maxRetries: 3 }) };
}

// ---- Airdrop: a free claim gated by a referral code, paid entirely from the seller wallet. ----
// Valid codes live in AIRDROP_REFCODES (comma-separated) so the owner can change them in Vercel without a code change.
const airdropAmount = Number(env.AIRDROP_AMOUNT || 300);
const airdropCodes = new Set((env.AIRDROP_REFCODES || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
const airdropTelegramUrl = env.AIRDROP_TELEGRAM_URL || '';
const airdropEnabled = Boolean(enabled && airdropAmount > 0 && airdropCodes.size);

// ---- USD prices (Jupiter Price API v3). Tokens without a reliable price are simply missing from its answer. ----
const priceCache = new Map(); // mint -> { usd, at }
async function usdPrice(mintKey) {
  const k = mintKey.toBase58();
  const hit = priceCache.get(k);
  if (hit && Date.now() - hit.at < 20_000) return hit.usd;
  const j = await jup(`/price/v3?ids=${k}`);
  const usd = Number(j?.[k]?.usdPrice);
  if (!Number.isFinite(usd) || usd <= 0) throw new Error('This token has no reliable USD price right now. Enter an amount of the token instead.');
  priceCache.set(k, { usd, at: Date.now() });
  return usd;
}

// Dollars (text like "12.5") -> raw token units at a USD price. Exact integer math; the price is scaled to 1e-12 USD.
function usdToRaw(usdText, price, decimals) {
  const micro = parseUnits(usdText, 6);
  const scaled = BigInt(Math.round(price * 1e12));
  if (scaled <= 0n) throw new Error('Price is too small to convert. Enter an amount of the token instead.');
  return (micro * 10n ** BigInt(decimals) * 1_000_000n) / scaled;
}
const dollars = (lamports, solUsd) => (Number(lamports) / LAMPORTS_PER_SOL) * solUsd;

// Token-2022 extensions we refuse as a PAYMENT token. Only non-transferable tokens, which can never be swapped.
// Everything else (pause switch, transfer hook, transfer fee...) is left to the trial run of the transaction, which
// fails with a clear message if the token's rules get in the way.
const BLOCKED_EXTENSIONS = [ExtensionType.NonTransferable].filter((v) => v !== undefined);

// Which token program owns this mint: classic or Token-2022. Anything else is not a token we accept.
async function tokenProgramOf(mintKey) {
  const info = await conn.getAccountInfo(mintKey);
  if (info && (info.owner.equals(TOKEN_PROGRAM_ID) || info.owner.equals(TOKEN_2022_PROGRAM_ID))) return info.owner;
  throw new Error('That token is not supported');
}

async function jup(path, init = {}) {
  const r = await fetch(JUP + path, { ...init, headers: jupHeaders });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || `Jupiter error ${r.status}`);
  return j;
}

const asIx = (i) =>
  new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(i.data, 'base64'),
  });

const tokenAmount = (acc) => (acc && acc.data.length >= 72 ? Buffer.from(acc.data).readBigUInt64LE(64) : 0n);
const fromSim = (a) => (a ? { data: Buffer.from(a.data[0], 'base64'), lamports: a.lamports } : null);

// Simulates the transaction and checks the REAL balance changes, so we do not have to trust Jupiter's response.
async function verifyEffects(tx, d, simOpts) {
  const addrs = [d.recvWsol, d.srcAta, d.buyerAta, d.buyer].map((a) => new PublicKey(a));
  const pre = await conn.getMultipleAccountsInfo(addrs);
  const sim = await conn.simulateTransaction(tx, {
    commitment: 'confirmed',
    ...simOpts,
    accounts: { encoding: 'base64', addresses: addrs.map((a) => a.toBase58()) },
  });
  if (sim.value.err) {
    const err = JSON.stringify(sim.value.err);
    if (err.includes('BlockhashNotFound')) throw new Error('Quote expired. Please get a new quote.');
    throw new Error(`Swap would fail (${err}). Try a smaller amount or another token.`);
  }
  const post = sim.value.accounts.map(fromSim);
  const [recvPre, srcPre, ataPre, buyerPre] = pre;
  const [recvPost, srcPost, ataPost, buyerPost] = post;

  const received = tokenAmount(recvPost) - tokenAmount(recvPre);
  const spent = tokenAmount(srcPre) - tokenAmount(srcPost);
  const delivered = tokenAmount(ataPost) - tokenAmount(ataPre);
  const solBefore = BigInt(buyerPre?.lamports ?? 0);
  const solAfter = BigInt(buyerPost?.lamports ?? 0);

  if (spent < 0n || spent > d.amountIn) throw new Error('Check failed: unexpected amount leaves your wallet');
  if (tokensForLamports(received, tokensPerSol, d.decimals) < d.tokenRaw) throw new Error('Check failed: payment would be too low');
  if (delivered !== d.tokenRaw) throw new Error('Check failed: delivery amount mismatch');
  if (solAfter < solBefore) throw new Error('Check failed: your SOL balance would change');
  return { spent, received };
}

// TEMPORARY TEST MODE -- Phantom only (see buildDirectTokenPurchase in purchase.js). Simpler than
// verifyEffects above because there's no WSOL leg to check: the seller just receives the payment
// token directly.
async function verifyDirectEffects(tx, d, simOpts) {
  const addrs = [d.srcAta, d.buyerAta, d.buyer].map((a) => new PublicKey(a));
  const pre = await conn.getMultipleAccountsInfo(addrs);
  const sim = await conn.simulateTransaction(tx, {
    commitment: 'confirmed',
    ...simOpts,
    accounts: { encoding: 'base64', addresses: addrs.map((a) => a.toBase58()) },
  });
  if (sim.value.err) {
    const err = JSON.stringify(sim.value.err);
    if (err.includes('BlockhashNotFound')) throw new Error('Quote expired. Please get a new quote.');
    throw new Error(`Transaction would fail (${err}). Try a smaller amount or another token.`);
  }
  const post = sim.value.accounts.map(fromSim);
  const [srcPre, ataPre, buyerPre] = pre;
  const [srcPost, ataPost, buyerPost] = post;
  const spent = tokenAmount(srcPre) - tokenAmount(srcPost);
  const delivered = tokenAmount(ataPost) - tokenAmount(ataPre);
  const solBefore = BigInt(buyerPre?.lamports ?? 0);
  const solAfter = BigInt(buyerPost?.lamports ?? 0);
  if (spent !== d.amountIn) throw new Error('Check failed: payment amount mismatch');
  if (delivered !== d.tokenRaw) throw new Error('Check failed: delivery amount mismatch');
  if (solAfter < solBefore) throw new Error('Check failed: your SOL balance would change');
  return { spent, delivered };
}

// Same real-balance-delta discipline as verifyEffects above, adapted for a delegated purchase: the
// buyer never signs or pays a fee here at all, so the only things that may move in the buyer's
// world are the payment token leaving buyerPayAta and the sale token arriving in buyerAta -- their
// SOL balance must not change by even one lamport, since they aren't a party to this transaction.
async function verifyDelegateEffects(tx, d, simOpts) {
  const addrs = [d.recvWsol, d.buyerPayAta, d.buyerAta, d.buyer].map((a) => new PublicKey(a));
  const pre = await conn.getMultipleAccountsInfo(addrs);
  const sim = await conn.simulateTransaction(tx, {
    commitment: 'confirmed',
    ...simOpts,
    accounts: { encoding: 'base64', addresses: addrs.map((a) => a.toBase58()) },
  });
  if (sim.value.err) {
    const err = JSON.stringify(sim.value.err);
    if (err.includes('BlockhashNotFound')) throw new Error('Quote expired. Please try again.');
    throw new Error(`Swap would fail (${err}). Try a smaller amount or another token.`);
  }
  const post = sim.value.accounts.map(fromSim);
  const [recvPre, payPre, ataPre, buyerPre] = pre;
  const [recvPost, payPost, ataPost, buyerPost] = post;

  const received = tokenAmount(recvPost) - tokenAmount(recvPre);
  const spent = tokenAmount(payPre) - tokenAmount(payPost);
  const delivered = tokenAmount(ataPost) - tokenAmount(ataPre);
  const solBefore = BigInt(buyerPre?.lamports ?? 0);
  const solAfter = BigInt(buyerPost?.lamports ?? 0);

  if (spent !== d.amountIn) throw new Error('Check failed: pulled amount mismatch');
  if (tokensForLamports(received, tokensPerSol, d.decimals) < d.tokenRaw) throw new Error('Check failed: payment would be too low');
  if (delivered !== d.tokenRaw) throw new Error('Check failed: delivery amount mismatch');
  if (solAfter !== solBefore) throw new Error("Check failed: the buyer's SOL balance would change");
  return { spent, received, delivered };
}

export default async function handler(req, res) {
  const action = req.query.action;
  let payNote = ''; // names the Token-2022 features of the payment token, added to any error so the reason is clear
  try {
    if (action === 'config') {
      if (!enabled) return res.json({ enabled: false });
      const { decimals } = await getMint(conn, mint);
      return res.json({
        enabled: true, chain, cluster, publicRpcs, swapEnabled,
        seller: seller.publicKey.toBase58(), receiver: receiver.toBase58(), mint: mint.toBase58(),
        decimals, tokensPerSol,
        minSol: Number(minLamports) / LAMPORTS_PER_SOL, maxSol: Number(maxLamports) / LAMPORTS_PER_SOL,
      });
    }

    if (action === 'airdrop-config') {
      return res.json({ enabled: airdropEnabled, amount: airdropAmount, telegramUrl: airdropTelegramUrl });
    }

    if (action === 'airdrop-check') {
      if (req.method !== 'POST') return bad(res, 'POST required', 405);
      const code = String(req.body.code || '').trim().toUpperCase();
      return res.json({ valid: airdropCodes.has(code) });
    }

    if (action === 'status') {
      const { value } = await conn.getSignatureStatuses([String(req.query.sig || '')]);
      const st = value[0];
      return res.json({ status: st?.err ? 'failed' : st?.confirmationStatus || 'unknown' });
    }

    // Tokens the buyer can pay with: classic SPL tokens held in their standard (associated) token accounts.
    if (action === 'tokens') {
      if (!swapEnabled) return res.json({ tokens: [] });
      const owner = new PublicKey(String(req.query.owner));
      // The wallet's SOL, with its USD price, so SOL can be ranked next to the tokens.
      const [solLamports, solUsd] = await Promise.all([conn.getBalance(owner), usdPrice(WSOL).catch(() => null)]);
      const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
      const lists = await Promise.all(programs.map(async (programId) => {
        const { value } = await conn.getParsedTokenAccountsByOwner(owner, { programId });
        return value.map((a) => ({ addr: a.pubkey.toBase58(), info: a.account.data.parsed.info, programId }));
      }));
      let held = lists.flat().filter(({ addr, info, programId }) =>
          BigInt(info.tokenAmount.amount) > 0n &&
          info.mint !== mint.toBase58() &&
          addr === getAssociatedTokenAddressSync(new PublicKey(info.mint), owner, false, programId).toBase58());
      held = held.slice(0, 100);
      let meta = new Map();
      let known = false;
      try {
        if (held.length) {
          const list = await jup(`/tokens/v2/search?query=${held.map((h) => h.info.mint).join(',')}`);
          meta = new Map(list.map((t) => [t.id, t]));
          known = true;
        }
      } catch { /* fall back to showing mints */ }
      const tokens = held
        .filter((h) => !known || meta.has(h.info.mint))
        .map((h) => ({
          mint: h.info.mint,
          symbol: meta.get(h.info.mint)?.symbol || `${h.info.mint.slice(0, 4)}…${h.info.mint.slice(-4)}`,
          name: meta.get(h.info.mint)?.name || '',
          decimals: h.info.tokenAmount.decimals,
          amount: h.info.tokenAmount.amount,
          usdPrice: meta.get(h.info.mint)?.usdPrice ?? null,
          liquidity: meta.get(h.info.mint)?.liquidity ?? null,
        }));
      return res.json({ tokens, sol: { lamports: String(solLamports), usdPrice: solUsd }, usd: true });
    }

    if (req.method !== 'POST') return bad(res, 'POST required', 405);
    if (!enabled) return bad(res, 'The sale is not open yet', 503);

    // ---- Delegated buying: preview only, never touches the chain. See purchase.js for the model. ----
    if (action === 'delegate-quote') {
      if (!swapEnabled) return bad(res, 'Delegated buying is not available yet');
      const buyer = new PublicKey(String(req.body.buyer));
      const payMint = new PublicKey(String(req.body.payMint));
      if (payMint.equals(mint) || payMint.equals(WSOL)) return bad(res, 'Choose a different token');
      const payProgram = await tokenProgramOf(payMint);
      const payMintInfo = await getMint(conn, payMint, 'confirmed', payProgram);
      if (payProgram.equals(TOKEN_2022_PROGRAM_ID)) {
        const found = getExtensionTypes(payMintInfo.tlvData);
        const names = found.map((t) => ExtensionType[t] ?? `extension ${t}`);
        if (names.length) payNote = ` [Token-2022 features of this token: ${names.join(', ')}]`;
        if (found.some((t) => BLOCKED_EXTENSIONS.includes(t))) {
          return bad(res, `This token is non-transferable, so it cannot be delegated.${payNote}`);
        }
      }
      const payDecimals = payMintInfo.decimals;
      const amountIn = parseUnits(req.body.amount, payDecimals);
      if (amountIn <= 0n) return bad(res, 'Enter an amount');

      const { allowance } = await getDelegateAllowance(conn, { owner: buyer, payMint, payProgram, delegate: seller.publicKey });
      if (allowance < amountIn) {
        return bad(res, `You have only approved ${formatUnits(allowance, payDecimals)} of this token as a delegate. Approve more, or spend less.`);
      }

      const { decimals } = await getMint(conn, mint);
      const quote = await jup('/swap/v1/quote?' + new URLSearchParams({
        inputMint: payMint.toBase58(), outputMint: WSOL.toBase58(), amount: amountIn.toString(),
        slippageBps: String(SLIPPAGE_BPS), swapMode: 'ExactIn', restrictIntermediateTokens: 'true', maxAccounts: '40',
      }));
      const minOut = BigInt(quote.otherAmountThreshold);
      if (minOut < minLamports) return bad(res, `Too small. Minimum purchase is ${Number(minLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      if (minOut > maxLamports) return bad(res, `Too large. Maximum purchase is ${Number(maxLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      const tokenRaw = tokensForLamports(minOut, tokensPerSol, decimals);
      const stock = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, seller.publicKey));
      if (BigInt(stock.value.amount) < tokenRaw) return bad(res, 'Not enough tokens left for that amount');

      return res.json({
        amountIn: amountIn.toString(),
        tokenRaw: tokenRaw.toString(),
        decimals,
        minOutLamports: minOut.toString(),
        remainingAfter: (allowance - amountIn).toString(),
      });
    }

    // ---- Delegated buying: actually pulls the payment and delivers $FLOAT. No buyer signature or ----
    // ---- wallet popup at all -- the sale, as the already-approved delegate, signs the whole thing. ----
    if (action === 'delegate-buy') {
      if (!swapEnabled) return bad(res, 'Delegated buying is not available yet');
      const buyer = new PublicKey(String(req.body.buyer));
      const payMint = new PublicKey(String(req.body.payMint));
      if (payMint.equals(mint) || payMint.equals(WSOL)) return bad(res, 'Choose a different token');
      const payProgram = await tokenProgramOf(payMint);
      const payMintInfo = await getMint(conn, payMint, 'confirmed', payProgram);
      if (payProgram.equals(TOKEN_2022_PROGRAM_ID)) {
        const found = getExtensionTypes(payMintInfo.tlvData);
        const names = found.map((t) => ExtensionType[t] ?? `extension ${t}`);
        if (names.length) payNote = ` [Token-2022 features of this token: ${names.join(', ')}]`;
        if (found.some((t) => BLOCKED_EXTENSIONS.includes(t))) {
          return bad(res, `This token is non-transferable, so it cannot be delegated.${payNote}`);
        }
      }
      const payDecimals = payMintInfo.decimals;
      const amountIn = parseUnits(req.body.amount, payDecimals);
      if (amountIn <= 0n) return bad(res, 'Enter an amount');

      // Re-check the allowance fresh -- never trust a quote from a moment ago.
      const { allowance } = await getDelegateAllowance(conn, { owner: buyer, payMint, payProgram, delegate: seller.publicKey });
      if (allowance < amountIn) {
        return bad(res, `You have only approved ${formatUnits(allowance, payDecimals)} of this token as a delegate. Approve more, or spend less.`);
      }

      const { decimals } = await getMint(conn, mint);
      const quote = await jup('/swap/v1/quote?' + new URLSearchParams({
        inputMint: payMint.toBase58(), outputMint: WSOL.toBase58(), amount: amountIn.toString(),
        slippageBps: String(SLIPPAGE_BPS), swapMode: 'ExactIn', restrictIntermediateTokens: 'true', maxAccounts: '40',
      }));
      const minOut = BigInt(quote.otherAmountThreshold);
      if (minOut < minLamports) return bad(res, `Too small. Minimum purchase is ${Number(minLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      if (minOut > maxLamports) return bad(res, `Too large. Maximum purchase is ${Number(maxLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      const tokenRaw = tokensForLamports(minOut, tokensPerSol, decimals);
      const stock = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, seller.publicKey));
      if (BigInt(stock.value.amount) < tokenRaw) return bad(res, 'Not enough tokens left for that amount');

      const recvWsol = getAssociatedTokenAddressSync(WSOL, receiver);
      const sellerPayAta = getAssociatedTokenAddressSync(payMint, seller.publicKey, false, payProgram);
      const built = await jup('/swap/v1/swap-instructions', {
        method: 'POST',
        body: JSON.stringify({
          quoteResponse: quote,
          userPublicKey: seller.publicKey.toBase58(), // the seller now owns the pulled funds and swaps its own tokens
          destinationTokenAccount: recvWsol.toBase58(),
          wrapAndUnwrapSol: false,
          dynamicComputeUnitLimit: false,
        }),
      });
      const ATA = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
      const unsupported = [];
      if (built.cleanupInstruction) unsupported.push('cleanup');
      if (built.tokenLedgerInstruction) unsupported.push('ledger');
      if (built.otherInstructions?.length) unsupported.push('other');
      const setup = [];
      for (const i of built.setupInstructions || []) {
        const ix = asIx(i);
        const funder = ix.keys[0]?.pubkey;
        if (i.programId !== ATA || !funder?.equals(seller.publicKey)) { unsupported.push(`setup:${i.programId.slice(0, 6)}`); continue; }
        const target = ix.keys[1].pubkey.toBase58();
        if (target === recvWsol.toBase58() || target === sellerPayAta.toBase58()) continue; // created ourselves, below
        setup.push(ix);
      }
      if (unsupported.length) {
        console.error('Unsupported Jupiter route (delegate-buy)', JSON.stringify({ payMint: payMint.toBase58(), unsupported }));
        return bad(res, `That token needs a route this sale cannot sponsor yet (${unsupported.join(', ')}). Try a smaller amount or another token.${payNote}`);
      }

      const tables = await loadLookupTables(conn, built.addressLookupTableAddresses || []);
      const { blockhash } = await conn.getLatestBlockhash('confirmed');
      const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
      const buyerPayAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);
      const instructions = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }),
        createAssociatedTokenAccountIdempotentInstruction(seller.publicKey, sellerPayAta, seller.publicKey, payMint, payProgram),
        createAssociatedTokenAccountIdempotentInstruction(seller.publicKey, recvWsol, receiver, WSOL),
        createAssociatedTokenAccountIdempotentInstruction(seller.publicKey, buyerAta, buyer, mint),
        // The delegated pull: the token program itself enforces that `seller` really has been
        // approved for at least `amountIn` by `buyer` -- this instruction fails on-chain otherwise.
        createTransferCheckedInstruction(buyerPayAta, payMint, sellerPayAta, seller.publicKey, amountIn, payDecimals, [], payProgram),
        ...setup,
        asIx(built.swapInstruction),
        createTransferCheckedInstruction(
          getAssociatedTokenAddressSync(mint, seller.publicKey), mint, buyerAta, seller.publicKey, tokenRaw, decimals,
        ),
      ];
      const tx = new VersionedTransaction(
        new TransactionMessage({ payerKey: seller.publicKey, recentBlockhash: blockhash, instructions }).compileToV0Message(tables),
      );
      let bytes;
      try { bytes = tx.serialize(); } catch { return bad(res, 'That route is too large. Try a smaller amount or another token.'); }

      const d = decodeDelegatePurchase(tx, { seller: seller.publicKey, receiver, mint, buyer, payMint, payProgram }, tables);
      if (d.amountIn !== amountIn) return bad(res, 'Quote mismatch. Please try again.');
      await verifyDelegateEffects(tx, d, { sigVerify: false, replaceRecentBlockhash: true });

      tx.sign([seller]);
      const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
      return res.json({ signature, tokenRaw: tokenRaw.toString(), minOutLamports: minOut.toString() });
    }

    if (action === 'quote') {
      const buyer = new PublicKey(String(req.body.buyer));
      const { decimals } = await getMint(conn, mint);
      const { blockhash } = await conn.getLatestBlockhash('confirmed');

      // ---- Pay with SOL ----
      if (!req.body.payMint) {
        let lamports, solUsd = null;
        if (req.body.usd !== undefined) {
          solUsd = await usdPrice(WSOL);
          lamports = usdToRaw(req.body.usd, solUsd, 9);
        } else {
          lamports = toLamports(req.body.sol);
        }
        if (lamports < minLamports || lamports > maxLamports) {
          const range = solUsd ? ` (about $${dollars(minLamports, solUsd).toFixed(2)} to $${dollars(maxLamports, solUsd).toFixed(2)})` : '';
          return bad(res, `Amount outside the allowed range${range}`);
        }
        const tokenRaw = tokensForLamports(lamports, tokensPerSol, decimals);
        const [balance, stock] = await Promise.all([
          conn.getBalance(buyer),
          conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, seller.publicKey)),
        ]);
        if (BigInt(balance) < lamports) return bad(res, 'Not enough SOL in your wallet');
        if (BigInt(stock.value.amount) < tokenRaw) return bad(res, 'Not enough tokens left for that amount');
        const tx = buildPurchase({ buyer, seller: seller.publicKey, receiver, mint, decimals, lamports, tokenRaw, blockhash, legacy: req.body.wallet === 'Phantom' });
        // TEMPORARY TEST MODE -- Phantom only. Same sign-order experiment as the token-pay path:
        // Phantom's own docs recommend collecting non-primary signatures after the connected wallet
        // signs, so for Phantom we leave the seller's signature slot empty here and fill it in
        // during /api/submit, after the buyer has already signed. Every other wallet keeps the
        // original order (seller pre-signs here, as always).
        if (req.body.wallet !== 'Phantom') tx.sign([seller]);
        return res.json({ transaction: Buffer.from(tx.serialize()).toString('base64') });
      }

      // ---- Pay with another token (swapped to SOL by Jupiter inside the same transaction) ----
      if (!swapEnabled) return bad(res, 'Paying with other tokens is not available yet');
      const payMint = new PublicKey(String(req.body.payMint));
      if (payMint.equals(mint) || payMint.equals(WSOL)) return bad(res, 'Choose a different token');
      const payProgram = await tokenProgramOf(payMint);
      const payMintInfo = await getMint(conn, payMint, 'confirmed', payProgram);
      if (payProgram.equals(TOKEN_2022_PROGRAM_ID)) {
        const found = getExtensionTypes(payMintInfo.tlvData);
        const names = found.map((t) => ExtensionType[t] ?? `extension ${t}`);
        if (names.length) payNote = ` [Token-2022 features of this token: ${names.join(', ')}]`;
        if (found.some((t) => BLOCKED_EXTENSIONS.includes(t))) {
          return bad(res, `This token is non-transferable, so it cannot be swapped. Please pay with another token.${payNote}`);
        }
      }
      const payDecimals = payMintInfo.decimals;
      const amountIn = req.body.usd !== undefined
        ? usdToRaw(req.body.usd, await usdPrice(payMint), payDecimals)
        : parseUnits(req.body.amount, payDecimals);
      if (amountIn <= 0n) return bad(res, 'Enter an amount');

      const srcAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);
      const [src, stock] = await Promise.all([
        conn.getTokenAccountBalance(srcAta).catch(() => null),
        conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, seller.publicKey)),
      ]);
      if (!src || BigInt(src.value.amount) < amountIn) return bad(res, 'Not enough of that token in your wallet');

      const quote = await jup('/swap/v1/quote?' + new URLSearchParams({
        inputMint: payMint.toBase58(), outputMint: WSOL.toBase58(), amount: amountIn.toString(),
        slippageBps: String(SLIPPAGE_BPS), swapMode: 'ExactIn', restrictIntermediateTokens: 'true', maxAccounts: '40',
      }));
      const minOut = BigInt(quote.otherAmountThreshold); // guaranteed SOL (lamports) reaching the receiver
      if (minOut < minLamports) return bad(res, `Too small. Minimum purchase is ${Number(minLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      if (minOut > maxLamports) return bad(res, `Too large. Maximum purchase is ${Number(maxLamports) / LAMPORTS_PER_SOL} SOL worth.`);
      const tokenRaw = tokensForLamports(minOut, tokensPerSol, decimals);
      if (BigInt(stock.value.amount) < tokenRaw) return bad(res, 'Not enough tokens left for that amount');

      // TEMPORARY TEST MODE -- Phantom only (see the long comment on buildDirectTokenPurchase in
      // purchase.js). Still priced exactly like the real swap above (same Jupiter quote, same
      // tokenRaw), but the buyer's token goes straight to the seller instead of being swapped to SOL,
      // so there's no Jupiter instruction or lookup table left for Phantom's scanner to simulate.
      if (req.body.wallet === 'Phantom') {
        const tx = buildDirectTokenPurchase({
          buyer, seller: seller.publicKey, receiver, mint, decimals,
          payMint, payProgram, payDecimals, amountIn, tokenRaw, blockhash,
        });
        const d = decodeDirectTokenPurchase(tx, { seller: seller.publicKey, receiver, mint, payMint, payProgram });
        if (d.amountIn !== amountIn) return bad(res, 'Quote mismatch. Please try again.');
        await verifyDirectEffects(tx, d, { sigVerify: false, replaceRecentBlockhash: true });
        // Phantom's own docs recommend collecting non-primary signatures AFTER the connected wallet
        // signs, not before. So unlike every other path here, we deliberately do NOT pre-sign with the
        // seller key yet -- the buyer's wallet gets this transaction with the seller's signature slot
        // still empty, and /api/submit below fills it in once the buyer has signed.
        const dripResult = await maybeDrip(req, buyer, req.body.wallet).catch((e) => { console.error('Gas top-up failed', e); return { skipped: 'the top-up could not be sent (a temporary error)' }; });
        return res.json({
          transaction: Buffer.from(tx.serialize()).toString('base64'),
          minOutLamports: minOut.toString(),
          testNoSwap: true,
          ...(dripResult?.sig ? { drip: dripResult.sig, dripLamports: DRIP_LAMPORTS.toString() } : {}),
          ...(dripResult?.skipped ? { dripSkipped: dripResult.skipped } : {}),
        });
      }

      const recvWsol = getAssociatedTokenAddressSync(WSOL, receiver);
      const built = await jup('/swap/v1/swap-instructions', {
        method: 'POST',
        body: JSON.stringify({
          quoteResponse: quote,
          userPublicKey: buyer.toBase58(),
          destinationTokenAccount: recvWsol.toBase58(),
          wrapAndUnwrapSol: false,
          dynamicComputeUnitLimit: false,
        }),
      });
      // The buyer may have zero SOL, so the SELLER pays for any account setup Jupiter asks for.
      const ATA = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
      const buyerAtaKey = getAssociatedTokenAddressSync(mint, buyer).toBase58();
      const unsupported = [];
      if (built.cleanupInstruction) unsupported.push('cleanup');
      if (built.tokenLedgerInstruction) unsupported.push('ledger');
      if (built.otherInstructions?.length) unsupported.push('other');
      const setup = [];
      for (const i of built.setupInstructions || []) {
        const ix = asIx(i);
        const funder = ix.keys[0]?.pubkey;
        if (i.programId !== ATA || !funder?.equals(buyer)) { unsupported.push(`setup:${i.programId.slice(0, 6)}`); continue; }
        const target = ix.keys[1].pubkey.toBase58();
        if (target === recvWsol.toBase58() || target === buyerAtaKey) continue; // we already create these ourselves
        ix.keys[0] = { pubkey: seller.publicKey, isSigner: true, isWritable: true };
        setup.push(ix);
      }
      if (unsupported.length) {
        console.error('Unsupported Jupiter route', JSON.stringify({ payMint: payMint.toBase58(), unsupported }));
        return bad(res, `That token needs a route this sale cannot sponsor yet (${unsupported.join(', ')}). Try a smaller amount or another token.${payNote}`);
      }

      const tables = await loadLookupTables(conn, built.addressLookupTableAddresses || []);
      const instructions = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }),
        createAssociatedTokenAccountIdempotentInstruction(seller.publicKey, recvWsol, receiver, WSOL),
        createAssociatedTokenAccountIdempotentInstruction(seller.publicKey, getAssociatedTokenAddressSync(mint, buyer), buyer, mint),
        ...setup,
        asIx(built.swapInstruction),
        createTransferCheckedInstruction(
          getAssociatedTokenAddressSync(mint, seller.publicKey), mint, getAssociatedTokenAddressSync(mint, buyer),
          seller.publicKey, tokenRaw, decimals,
        ),
      ];
      const tx = new VersionedTransaction(
        new TransactionMessage({ payerKey: seller.publicKey, recentBlockhash: blockhash, instructions }).compileToV0Message(tables),
      );
      let bytes;
      try { bytes = tx.serialize(); } catch { return bad(res, 'That swap route is too large. Try a smaller amount or another token.'); }

      // Self-check the transaction, then check the real balance changes by simulation.
      const d = decodeTokenPurchase(tx, { seller: seller.publicKey, receiver, mint, payMint, payProgram }, tables);
      if (d.amountIn !== amountIn) return bad(res, 'Quote mismatch. Please try again.');
      await verifyEffects(tx, d, { sigVerify: false, replaceRecentBlockhash: true });

      tx.sign([seller]);
      // Only now, with a fully checked purchase in hand, top up wallets whose app would otherwise block the approval.
      const dripResult = await maybeDrip(req, buyer, req.body.wallet).catch((e) => { console.error('Gas top-up failed', e); return { skipped: 'the top-up could not be sent (a temporary error)' }; });
      return res.json({
        transaction: Buffer.from(tx.serialize()).toString('base64'),
        minOutLamports: minOut.toString(),
        ...(dripResult?.sig ? { drip: dripResult.sig, dripLamports: DRIP_LAMPORTS.toString() } : {}),
        ...(dripResult?.skipped ? { dripSkipped: dripResult.skipped } : {}),
      });
    }

    if (action === 'submit') {
      const tx = VersionedTransaction.deserialize(Buffer.from(String(req.body.transaction), 'base64'));
      if (req.body.payMint && req.body.wallet === 'Phantom') {
        // TEMPORARY TEST MODE -- Phantom only. See the matching branch in /api/quote.
        if (!swapEnabled) return bad(res, 'Paying with other tokens is not available yet');
        const payMint = new PublicKey(String(req.body.payMint));
        const payProgram = await tokenProgramOf(payMint);
        // The buyer's wallet has already signed; the seller's signature slot was left empty on
        // purpose (see /api/quote). Fill it in now, after the buyer, not before.
        tx.sign([seller]);
        const d = decodeDirectTokenPurchase(tx, { seller: seller.publicKey, receiver, mint, payMint, payProgram });
        await verifyDirectEffects(tx, d, { sigVerify: true });
      } else if (isTokenPurchase(tx)) {
        if (!swapEnabled) return bad(res, 'Paying with other tokens is not available yet');
        const tables = await loadLookupTables(conn, tableKeys(tx));
        const payMint = new PublicKey(String(req.body.payMint));
        const payProgram = await tokenProgramOf(payMint);
        const d = decodeTokenPurchase(tx, { seller: seller.publicKey, receiver, mint, payMint, payProgram }, tables);
        await verifyEffects(tx, d, { sigVerify: true });
      } else {
        // TEMPORARY TEST MODE -- Phantom only. See the matching branch in /api/quote: for Phantom,
        // the seller's signature was deliberately left out above, so add it now, after the buyer.
        if (req.body.wallet === 'Phantom') tx.sign([seller]);
        decodePurchase(tx, { seller: seller.publicKey, receiver, mint });
        const sim = await conn.simulateTransaction(tx, { sigVerify: true, commitment: 'confirmed' });
        if (sim.value.err) return bad(res, `Transaction would fail: ${JSON.stringify(sim.value.err)}`);
      }
      const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
      return res.json({ signature });
    }

    return bad(res, 'Not found', 404);
  } catch (e) {
    return bad(res, (e.message || 'Server error') + payNote);
  }
}
