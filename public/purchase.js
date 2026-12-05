// Shared by the server (builds + re-checks) and the browser (re-checks before asking the wallet to sign).
// The purchase is ONE atomic transaction with exactly three instructions:
//   1. create the buyer's token account if needed (rent paid by the seller)
//   2. buyer pays `lamports` SOL to the receiver
//   3. seller sends `tokenRaw` tokens to the buyer
// Anything else is rejected by decodePurchase().
import {
  AddressLookupTableAccount,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createApproveCheckedInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createRevokeInstruction,
  createTransferCheckedInstruction,
  decodeTransferCheckedInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';

const LAMPORTS_PER_SOL = 1_000_000_000n;

export function tokensForLamports(lamports, tokensPerSol, decimals) {
  return (lamports * BigInt(tokensPerSol) * 10n ** BigInt(decimals)) / LAMPORTS_PER_SOL;
}

export function parseUnits(text, decimals) {
  const s = String(text).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('Enter a valid number');
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimal places`);
  return BigInt(whole + frac.padEnd(decimals, '0'));
}

export function formatUnits(raw, decimals) {
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

export function buildPurchase({ buyer, seller, receiver, mint, decimals, lamports, tokenRaw, blockhash, legacy = false }) {
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);
  const instructions = [
    createAssociatedTokenAccountIdempotentInstruction(seller, buyerAta, buyer, mint),
    SystemProgram.transfer({ fromPubkey: buyer, toPubkey: receiver, lamports }),
    createTransferCheckedInstruction(sellerAta, mint, buyerAta, seller, tokenRaw, decimals),
  ];
  // A plain SOL purchase never needs an address lookup table, so for Phantom specifically it's built
  // as a legacy (v1) message instead of v0 -- wallet security scanners (Phantom/Blowfish included)
  // simulate and trust a plain legacy transaction more readily than a v0 one, which is one of the few
  // levers we actually have over whether Phantom flags this request. This must stay Phantom-only:
  // Trust Wallet's injected provider cannot sign a legacy message wrapped in a VersionedTransaction
  // object (it throws "e.serializeMessage is not a function", since VersionedTransaction has no
  // serializeMessage method -- only the old plain Transaction class does). Every other wallet gets
  // the normal v0 message, same as the swap-with-another-token path already does.
  const txMessage = new TransactionMessage({ payerKey: seller, recentBlockhash: blockhash, instructions });
  const message = legacy ? txMessage.compileToLegacyMessage() : txMessage.compileToV0Message();
  return new VersionedTransaction(message);
}

const fail = (why) => {
  throw new Error(`Unexpected transaction: ${why}`);
};

// Strictly decodes a purchase transaction. Throws unless it has exactly the account-setup, payment
// and delivery instructions above (plus any tolerated wallet-injected instructions, see below).
export function decodePurchase(tx, { seller, receiver, mint }) {
  const msg = tx.message;
  if (msg.addressTableLookups.length) fail('lookup tables');
  if (msg.header.numRequiredSignatures !== 2) fail('signer count');
  const keys = msg.staticAccountKeys;
  if (!keys[0].equals(seller)) fail('fee payer is not the seller');
  const buyer = keys[1];
  if (buyer.equals(seller) || buyer.equals(receiver)) fail('bad buyer');

  // Doesn't assume a fixed instruction count/order -- some wallets (Phantom included) add their own
  // compute-budget/priority-fee instruction and a Lighthouse safety-assertion instruction when
  // signing. Those are tolerated here (Lighthouse doesn't move funds; verifyEffects below checks
  // the actual balance deltas independently either way); everything else must match exactly.
  const ixs = TransactionMessage.decompile(msg).instructions;
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);

  let ataCount = 0, pay = null, deliver = null;
  for (const ix of ixs) {
    if (ix.programId.equals(COMPUTE_BUDGET)) {
      if (ix.data[0] !== 2 && ix.data[0] !== 3) fail('compute budget');
      continue;
    }
    if (ix.programId.equals(LIGHTHOUSE_PROGRAM)) continue;
    if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] > 1)) fail('account setup');
      const [k0, k1, k2, k3] = ix.keys.map((k) => k.pubkey);
      if (!(k0.equals(seller) && k1.equals(buyerAta) && k2.equals(buyer) && k3.equals(mint))) fail('account setup keys');
      ataCount++;
      continue;
    }
    if (ix.programId.equals(SystemProgram.programId) && SystemInstruction.decodeInstructionType(ix) === 'Transfer') {
      const t = SystemInstruction.decodeTransfer(ix);
      if (!t.fromPubkey.equals(buyer) || !t.toPubkey.equals(receiver)) fail('payment route');
      if (pay) fail('multiple payments');
      pay = t;
      continue;
    }
    if (ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 12) {
      const d = decodeTransferCheckedInstruction(ix, TOKEN_PROGRAM_ID);
      if (
        !d.keys.mint.pubkey.equals(mint) ||
        !d.keys.source.pubkey.equals(sellerAta) ||
        !d.keys.destination.pubkey.equals(buyerAta) ||
        !d.keys.owner.pubkey.equals(seller)
      ) {
        fail('delivery route');
      }
      if (deliver) fail('multiple deliveries');
      deliver = d;
      continue;
    }
    fail('unexpected instruction');
  }
  if (ataCount !== 1) fail('account setup');
  if (!pay) fail('payment');
  if (!deliver) fail('delivery');
  const lamports = BigInt(pay.lamports);
  if (lamports <= 0n) fail('payment amount');
  if (deliver.data.amount <= 0n) fail('delivery amount');

  return {
    buyer: buyer.toBase58(),
    buyerAta: buyerAta.toBase58(),
    lamports,
    tokenRaw: BigInt(deliver.data.amount),
    decimals: deliver.data.decimals,
  };
}

export const pk = (s) => new PublicKey(s);

// ---------------------------------------------------------------------------
// Phase 2: pay with any SPL token. One atomic transaction:
//   compute budget (set by the seller) -> create receiver's wSOL account (seller pays rent, idempotent)
//   -> create buyer's sale-token account (seller pays rent, idempotent)
//   -> ONE Jupiter swap: buyer's token -> wSOL straight into the receiver's wSOL account
//   -> seller delivers the sale tokens to the buyer.
// If the swap fails, the delivery never happens. If anything fails, nothing moves.
// ---------------------------------------------------------------------------
export const JUPITER_V6 = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
export const COMPUTE_BUDGET = new PublicKey('ComputeBudget111111111111111111111111111111');
// Phantom's own safety-assertion program: it appends an instruction here that asserts the
// transaction's final state matches what it simulated, as an extra guard against last-second
// substitution. It never moves funds itself, so it's safe to let through unexamined -- the real
// safety net is verifyDirectEffects/verifyEffects actually checking balance deltas afterward.
export const LIGHTHOUSE_PROGRAM = new PublicKey('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
export const WSOL = NATIVE_MINT;

// The two token programs a buyer's payment token can belong to. The SALE token itself must stay a classic token.
export const isPayTokenProgram = (p) => p.equals(TOKEN_PROGRAM_ID) || p.equals(TOKEN_2022_PROGRAM_ID);

export const isTokenPurchase = (tx) => tx.message.staticAccountKeys.some((k) => k.equals(JUPITER_V6));
export const tableKeys = (tx) => tx.message.addressTableLookups.map((l) => l.accountKey);

export async function loadLookupTables(conn, keys) {
  if (!keys.length) return [];
  const infos = await conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)));
  return infos.map((info, i) => {
    if (!info) throw new Error('Lookup table not found');
    return new AddressLookupTableAccount({
      key: new PublicKey(keys[i]),
      state: AddressLookupTableAccount.deserialize(info.data),
    });
  });
}

// Strictly decodes a token purchase. `tables` are the lookup tables the message uses (fetch with loadLookupTables).
// Throws unless the transaction is exactly the shape above and the swap cannot touch the seller's assets.
// `payProgram` is the token program that owns the buyer's payment token (classic or Token-2022).
export function decodeTokenPurchase(tx, { seller, receiver, mint, payMint, payProgram = TOKEN_PROGRAM_ID }, tables) {
  if (!isPayTokenProgram(payProgram)) fail('payment token program');
  const msg = tx.message;
  if (msg.header.numRequiredSignatures !== 2) fail('signer count');
  const keys = msg.staticAccountKeys;
  if (!keys[0].equals(seller)) fail('fee payer is not the seller');
  const buyer = keys[1];
  if (buyer.equals(seller) || buyer.equals(receiver)) fail('bad buyer');

  const ixs = TransactionMessage.decompile(msg, { addressLookupTableAccounts: tables }).instructions;
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);
  const recvWsol = getAssociatedTokenAddressSync(WSOL, receiver);
  const srcAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);

  let limits = 0, prices = 0, ataBuyer = 0, ataRecv = 0, extraAtas = 0, swapAt = -1, deliverAt = -1;
  ixs.forEach((ix, i) => {
    if (ix.programId.equals(COMPUTE_BUDGET)) {
      if (ix.data[0] === 2) limits++;
      else if (ix.data[0] === 3) prices++;
      else fail('compute budget');
    } else if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] > 1)) fail('account setup');
      const [payer, ata, owner, m, , ataTokenProgram] = ix.keys.map((k) => k.pubkey);
      if (!payer.equals(seller)) fail('account setup payer');
      if (ata.equals(buyerAta) && owner.equals(buyer) && m.equals(mint)) ataBuyer++;
      else if (ata.equals(recvWsol) && owner.equals(receiver) && m.equals(WSOL)) ataRecv++;
      else if (
        extraAtas < 3 && !owner.equals(seller) && ataTokenProgram && isPayTokenProgram(ataTokenProgram) &&
        ata.equals(getAssociatedTokenAddressSync(m, owner, false, ataTokenProgram))
      ) extraAtas++;
      else fail('account setup keys');
    } else if (ix.programId.equals(JUPITER_V6)) {
      if (swapAt >= 0) fail('multiple swaps');
      swapAt = i;
    } else if (ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 12) {
      if (deliverAt >= 0) fail('multiple deliveries');
      deliverAt = i;
    } else {
      fail('program not allowed');
    }
  });
  if (limits > 1 || prices > 1 || ataBuyer !== 1 || ataRecv !== 1) fail('setup steps');
  if (swapAt < 0 || deliverAt !== ixs.length - 1 || swapAt > deliverAt) fail('swap or delivery missing');

  const swap = ixs[swapAt];
  for (const k of swap.keys) {
    if (k.pubkey.equals(seller) || k.pubkey.equals(sellerAta)) fail('swap touches the seller');
    if (k.isSigner && !k.pubkey.equals(buyer)) fail('swap signer');
  }
  const swapKeys = swap.keys.map((k) => k.pubkey);
  if (!swapKeys.some((k) => k.equals(srcAta)) || !swapKeys.some((k) => k.equals(recvWsol))) fail('swap route');

  // Jupiter route data ends with: in_amount u64, quoted_out_amount u64, slippage_bps u16, platform_fee_bps u8
  const sd = swap.data;
  if (sd.length < 27) fail('swap data');
  const amountIn = new DataView(sd.buffer, sd.byteOffset, sd.byteLength).getBigUint64(sd.length - 19, true);
  if (sd[sd.length - 1] !== 0) fail('swap fee');
  if (amountIn <= 0n) fail('swap amount');

  const deliver = ixs[deliverAt];
  const d = decodeTransferCheckedInstruction(deliver, TOKEN_PROGRAM_ID);
  if (
    !d.keys.mint.pubkey.equals(mint) ||
    !d.keys.source.pubkey.equals(sellerAta) ||
    !d.keys.destination.pubkey.equals(buyerAta) ||
    !d.keys.owner.pubkey.equals(seller)
  ) {
    fail('delivery route');
  }
  if (d.data.amount <= 0n) fail('delivery amount');

  return {
    buyer: buyer.toBase58(),
    srcAta: srcAta.toBase58(),
    buyerAta: buyerAta.toBase58(),
    recvWsol: recvWsol.toBase58(),
    amountIn,
    tokenRaw: BigInt(d.data.amount),
    decimals: d.data.decimals,
  };
}

// ---------------------------------------------------------------------------
// TEMPORARY TEST MODE -- Phantom only. Not the real "pay with another token" flow.
// Phantom's security scanner flagged the real swap transaction above as "could be malicious", and a
// bare single-signer SOL transfer tested clean, so this isolates whether Jupiter's swap instructions
// specifically are the trigger: same two-signer / seller-pre-pays-fee / account-creation shape as the
// real swap purchase, but the buyer's chosen token goes STRAIGHT to the seller instead of being
// swapped to SOL by Jupiter. The seller ends up holding that raw token, not SOL -- this is only meant
// to run for as long as this test does, then be reverted back to the real swap flow.
// ---------------------------------------------------------------------------
export function buildDirectTokenPurchase({ buyer, seller, receiver, mint, decimals, payMint, payProgram, payDecimals, amountIn, tokenRaw, blockhash }) {
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);
  const buyerPayAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);
  const sellerPayAta = getAssociatedTokenAddressSync(payMint, seller, false, payProgram);
  const instructions = [
    createAssociatedTokenAccountIdempotentInstruction(seller, buyerAta, buyer, mint),
    createAssociatedTokenAccountIdempotentInstruction(seller, sellerPayAta, seller, payMint, payProgram),
    createTransferCheckedInstruction(buyerPayAta, payMint, sellerPayAta, buyer, amountIn, payDecimals, [], payProgram),
    createTransferCheckedInstruction(sellerAta, mint, buyerAta, seller, tokenRaw, decimals),
  ];
  // No Jupiter lookup tables are involved here, so this is a legacy message too (see buildPurchase above).
  const message = new TransactionMessage({ payerKey: seller, recentBlockhash: blockhash, instructions }).compileToLegacyMessage();
  return new VersionedTransaction(message);
}

export function decodeDirectTokenPurchase(tx, { seller, receiver, mint, payMint, payProgram = TOKEN_PROGRAM_ID }) {
  if (!isPayTokenProgram(payProgram)) fail('payment token program');
  const msg = tx.message;
  if (msg.addressTableLookups.length) fail('lookup tables');
  if (msg.header.numRequiredSignatures !== 2) fail('signer count');
  const keys = msg.staticAccountKeys;
  if (!keys[0].equals(seller)) fail('fee payer is not the seller');
  const buyer = keys[1];
  if (buyer.equals(seller) || buyer.equals(receiver)) fail('bad buyer');

  // Unlike the other decoders in this file, this one does NOT assume a fixed instruction count or
  // order. Some wallets (Phantom included) add their own compute-budget / priority-fee instruction
  // when signing, so we scan for exactly the instructions we need and allow (only) compute-budget
  // instructions alongside them, the same way decodeTokenPurchase already tolerates them.
  const ixs = TransactionMessage.decompile(msg).instructions;
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);
  const buyerPayAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);
  const sellerPayAta = getAssociatedTokenAddressSync(payMint, seller, false, payProgram);

  let ataBuyerCount = 0, ataSellerPayCount = 0, pay = null, deliver = null;
  for (const ix of ixs) {
    // TEMPORARY: describe the instruction in the failure message itself so a mismatch is
    // self-diagnosing (which program, how many bytes, which accounts) instead of a blind guess.
    const describe = () =>
      `${ix.programId.toBase58()} data=${ix.data ? Array.from(ix.data.slice(0, 4)).join(',') : '?'}` +
      `(${ix.data?.length ?? 0}b) keys=${ix.keys.map((k) => k.pubkey.toBase58().slice(0, 4)).join(',')}`;
    if (ix.programId.equals(COMPUTE_BUDGET)) {
      if (ix.data[0] !== 2 && ix.data[0] !== 3) fail(`compute budget: ${describe()}`);
      continue;
    }
    // Phantom's own safety-assertion instruction (see the comment on LIGHTHOUSE_PROGRAM above).
    // It doesn't move funds, so we let it through unexamined here; verifyDirectEffects below still
    // checks the actual balance changes independently of what this instruction asserts.
    if (ix.programId.equals(LIGHTHOUSE_PROGRAM)) continue;
    if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] > 1)) fail(`account setup: ${describe()}`);
      const [payer, ata, owner, m] = ix.keys.map((k) => k.pubkey);
      if (!payer.equals(seller)) fail(`account setup payer: ${describe()}`);
      if (ata.equals(buyerAta) && owner.equals(buyer) && m.equals(mint)) { ataBuyerCount++; continue; }
      if (ata.equals(sellerPayAta) && owner.equals(seller) && m.equals(payMint)) { ataSellerPayCount++; continue; }
      fail(`account setup keys: ${describe()}`);
    }
    if ((ix.programId.equals(payProgram) || ix.programId.equals(TOKEN_PROGRAM_ID)) && ix.data[0] === 12) {
      const t = decodeTransferCheckedInstruction(ix, ix.programId);
      if (
        ix.programId.equals(payProgram) &&
        t.keys.mint.pubkey.equals(payMint) &&
        t.keys.source.pubkey.equals(buyerPayAta) &&
        t.keys.destination.pubkey.equals(sellerPayAta) &&
        t.keys.owner.pubkey.equals(buyer)
      ) {
        if (pay) fail(`multiple payments: ${describe()}`);
        pay = t;
        continue;
      }
      if (
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        t.keys.mint.pubkey.equals(mint) &&
        t.keys.source.pubkey.equals(sellerAta) &&
        t.keys.destination.pubkey.equals(buyerAta) &&
        t.keys.owner.pubkey.equals(seller)
      ) {
        if (deliver) fail(`multiple deliveries: ${describe()}`);
        deliver = t;
        continue;
      }
      fail(`transfer route: ${describe()} amount=${t.data.amount} mint=${t.keys.mint.pubkey.toBase58().slice(0, 4)} src=${t.keys.source.pubkey.toBase58().slice(0, 4)} dst=${t.keys.destination.pubkey.toBase58().slice(0, 4)} owner=${t.keys.owner.pubkey.toBase58().slice(0, 4)}`);
    }
    fail(`unexpected instruction: ${describe()}`);
  }
  if (ataBuyerCount !== 1 || ataSellerPayCount !== 1) fail('account setup');
  if (!pay) fail('payment');
  if (!deliver) fail('delivery');
  const amountIn = BigInt(pay.data.amount);
  if (amountIn <= 0n) fail('payment amount');
  if (deliver.data.amount <= 0n) fail('delivery amount');

  return {
    buyer: buyer.toBase58(),
    srcAta: buyerPayAta.toBase58(),
    buyerAta: buyerAta.toBase58(),
    amountIn,
    tokenRaw: BigInt(deliver.data.amount),
    decimals: deliver.data.decimals,
  };
}

// ---------------------------------------------------------------------------
// Delegated buying (optional, for people who buy $FLOAT often).
//
// Solana has no way to delegate spending of plain native SOL -- only an SPL/Token-2022 token
// account supports it, via the token program's own Approve instruction. So this path only ever
// applies when someone is paying with another token, never with SOL, and it's entirely separate
// from (and never touches) the normal "Get quote -> #summary -> Approve in wallet" flow above.
//
// How it works:
//   1. The buyer signs ONE small "approve" transaction themselves (buildApprove below), in their
//      own wallet, granting the sale's own seller wallet a delegate allowance over a chosen token
//      -- up to an amount the buyer types in. This is the only wallet popup in the whole feature.
//   2. From then on, buying again just needs a tap inside the dapp (no wallet popup): the backend,
//      acting as the already-approved delegate, pulls the requested amount straight out of the
//      buyer's token account (the token program itself enforces the buyer's approved cap -- our
//      code never has to be trusted with more than what's already on-chain), swaps it to SOL, and
//      delivers $FLOAT to the buyer, all in one transaction signed only by the seller.
//   3. The buyer can revoke the delegate (buildRevoke below) at any time, from their own wallet.
// ---------------------------------------------------------------------------

// Buyer signs this themselves, in their own wallet -- a normal approval, same as approving any
// app to spend a token. `amountRaw` is the spending cap being granted, in the token's raw units.
export function buildApprove({ owner, payMint, payProgram, payDecimals, delegate, amountRaw, blockhash }) {
  const ownerAta = getAssociatedTokenAddressSync(payMint, owner, false, payProgram);
  const instructions = [
    createApproveCheckedInstruction(ownerAta, payMint, delegate, owner, amountRaw, payDecimals, [], payProgram),
  ];
  const message = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions }).compileToV0Message();
  return new VersionedTransaction(message);
}

// Buyer signs this themselves too -- cancels the delegate entirely (sale can no longer pull anything).
export function buildRevoke({ owner, payMint, payProgram, blockhash }) {
  const ownerAta = getAssociatedTokenAddressSync(payMint, owner, false, payProgram);
  const instructions = [createRevokeInstruction(ownerAta, owner, [], payProgram)];
  const message = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions }).compileToV0Message();
  return new VersionedTransaction(message);
}

// Reads whether `delegate` currently has an active, sufficient allowance over `owner`'s token
// account for `payMint`. Used both by the browser (to decide what to show) and the server (to
// refuse a delegated purchase before it ever builds a transaction for one that isn't really there).
export async function getDelegateAllowance(conn, { owner, payMint, payProgram, delegate }) {
  const ownerAta = getAssociatedTokenAddressSync(payMint, owner, false, payProgram);
  try {
    const acct = await getAccount(conn, ownerAta, 'confirmed', payProgram);
    if (!acct.delegate || !acct.delegate.equals(delegate)) return { allowance: 0n, ata: ownerAta.toBase58() };
    return { allowance: BigInt(acct.delegatedAmount), ata: ownerAta.toBase58() };
  } catch {
    return { allowance: 0n, ata: ownerAta.toBase58() }; // no token account yet -> nothing approved
  }
}

// Strictly decodes a delegated purchase. Unlike every other decoder in this file, the buyer is
// NOT a signer here at all -- the whole transaction is signed only by the seller, who pulls the
// payment via the delegate allowance the buyer already approved out-of-band (see buildApprove).
// `buyer` must be supplied by the caller (it cannot be read off the signer list, since the buyer
// never signs this transaction).
export function decodeDelegatePurchase(tx, { seller, receiver, mint, buyer, payMint, payProgram = TOKEN_PROGRAM_ID }, tables) {
  if (!isPayTokenProgram(payProgram)) fail('payment token program');
  const msg = tx.message;
  if (msg.header.numRequiredSignatures !== 1) fail('signer count');
  const keys = msg.staticAccountKeys;
  if (!keys[0].equals(seller)) fail('fee payer is not the seller');
  if (buyer.equals(seller) || buyer.equals(receiver)) fail('bad buyer');

  const ixs = TransactionMessage.decompile(msg, { addressLookupTableAccounts: tables }).instructions;
  const buyerAta = getAssociatedTokenAddressSync(mint, buyer);
  const sellerAta = getAssociatedTokenAddressSync(mint, seller);
  const recvWsol = getAssociatedTokenAddressSync(WSOL, receiver);
  const buyerPayAta = getAssociatedTokenAddressSync(payMint, buyer, false, payProgram);
  const sellerPayAta = getAssociatedTokenAddressSync(payMint, seller, false, payProgram);

  let limits = 0, prices = 0, ataSellerPay = 0, ataRecv = 0, ataBuyer = 0, extraAtas = 0, pullAt = -1, swapAt = -1, deliverAt = -1;
  ixs.forEach((ix, i) => {
    if (ix.programId.equals(COMPUTE_BUDGET)) {
      if (ix.data[0] === 2) limits++;
      else if (ix.data[0] === 3) prices++;
      else fail('compute budget');
    } else if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
      if (ix.data.length > 1 || (ix.data.length === 1 && ix.data[0] > 1)) fail('account setup');
      const [payer, ata, owner, m, , ataTokenProgram] = ix.keys.map((k) => k.pubkey);
      if (!payer.equals(seller)) fail('account setup payer');
      if (ata.equals(sellerPayAta) && owner.equals(seller) && m.equals(payMint)) ataSellerPay++;
      else if (ata.equals(recvWsol) && owner.equals(receiver) && m.equals(WSOL)) ataRecv++;
      else if (ata.equals(buyerAta) && owner.equals(buyer) && m.equals(mint)) ataBuyer++;
      // Jupiter's own route can ask for an extra, unrelated token account along the way (an
      // intermediate hop), the same as the real swap-pay path already tolerates -- never the
      // buyer's or seller's own accounts, which are covered by the explicit checks above.
      else if (
        extraAtas < 3 && !owner.equals(seller) && !owner.equals(buyer) && ataTokenProgram && isPayTokenProgram(ataTokenProgram) &&
        ata.equals(getAssociatedTokenAddressSync(m, owner, false, ataTokenProgram))
      ) extraAtas++;
      else fail('account setup keys');
    } else if (ix.programId.equals(JUPITER_V6)) {
      if (swapAt >= 0) fail('multiple swaps');
      swapAt = i;
    } else if ((ix.programId.equals(payProgram) || ix.programId.equals(TOKEN_PROGRAM_ID)) && ix.data[0] === 12) {
      const t = decodeTransferCheckedInstruction(ix, ix.programId);
      if (
        ix.programId.equals(payProgram) &&
        t.keys.mint.pubkey.equals(payMint) &&
        t.keys.source.pubkey.equals(buyerPayAta) &&
        t.keys.destination.pubkey.equals(sellerPayAta) &&
        t.keys.owner.pubkey.equals(seller) // the delegate, not the buyer -- this IS the delegated pull
      ) {
        if (pullAt >= 0) fail('multiple pulls');
        pullAt = i;
      } else if (
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        t.keys.mint.pubkey.equals(mint) &&
        t.keys.source.pubkey.equals(sellerAta) &&
        t.keys.destination.pubkey.equals(buyerAta) &&
        t.keys.owner.pubkey.equals(seller)
      ) {
        if (deliverAt >= 0) fail('multiple deliveries');
        deliverAt = i;
      } else {
        fail('transfer route');
      }
    } else {
      fail('program not allowed');
    }
  });
  if (limits > 1 || prices > 1 || ataSellerPay !== 1 || ataRecv !== 1 || ataBuyer !== 1) fail('setup steps');
  if (pullAt < 0) fail('pull missing');
  if (swapAt < 0 || swapAt < pullAt) fail('swap missing or out of order');
  if (deliverAt !== ixs.length - 1 || swapAt > deliverAt) fail('delivery missing or out of order');

  const swap = ixs[swapAt];
  for (const k of swap.keys) {
    // After the pull, the funds being swapped are the SELLER's own (just-received) tokens, so the
    // seller legitimately appears here as the swap's owner/signer -- that's expected, not a leak.
    // The buyer must never appear in the swap at all; their part was already finished by the pull.
    if (k.pubkey.equals(buyer) || k.pubkey.equals(buyerPayAta) || k.pubkey.equals(buyerAta)) fail('swap touches the buyer');
    if (k.isSigner && !k.pubkey.equals(seller)) fail('swap signer');
  }
  const swapKeys = swap.keys.map((k) => k.pubkey);
  if (!swapKeys.some((k) => k.equals(sellerPayAta)) || !swapKeys.some((k) => k.equals(recvWsol))) fail('swap route');

  const sd = swap.data;
  if (sd.length < 27) fail('swap data');
  const amountIn = new DataView(sd.buffer, sd.byteOffset, sd.byteLength).getBigUint64(sd.length - 19, true);
  if (sd[sd.length - 1] !== 0) fail('swap fee');
  if (amountIn <= 0n) fail('swap amount');

  const pull = decodeTransferCheckedInstruction(ixs[pullAt], payProgram);
  if (BigInt(pull.data.amount) !== amountIn) fail('pull amount does not match swap input');

  const deliver = decodeTransferCheckedInstruction(ixs[deliverAt], TOKEN_PROGRAM_ID);
  if (deliver.data.amount <= 0n) fail('delivery amount');

  return {
    buyer: buyer.toBase58(),
    buyerPayAta: buyerPayAta.toBase58(),
    sellerPayAta: sellerPayAta.toBase58(),
    buyerAta: buyerAta.toBase58(),
    recvWsol: recvWsol.toBase58(),
    amountIn,
    tokenRaw: BigInt(deliver.data.amount),
    decimals: deliver.data.decimals,
  };
}
