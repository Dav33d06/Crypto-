const mongoose = require('mongoose');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const { notify } = require('./notify');

const REQUIRED_CONFIRMATIONS = { BTC: 3, ERC20: 12, BEP20: 15 };
const RPC_URLS = {
  ERC20: process.env.ERC20_RPC_URL || 'https://eth.merkle.io',
  BEP20: process.env.BEP20_RPC_URL || 'https://bsc-rpc.publicnode.com'
};
const BTC_API_KEY = process.env.ALCHEMY_BTC_API_KEY || process.env.ALCHEMY_API_KEY || '';
const confirmationTimers = new Map();
const errorCounts = {};
function logLimited(network, message) {
  errorCounts[network] = errorCounts[network] || 0;
  if (errorCounts[network]++ < 5) console.warn(`[${network}] ${message}`);
}

async function handleTransfer({ network, toAddress, amount, txHash, currency, confirmations = 0 }) {
  network = String(network || '').toUpperCase();
  if (!['BTC','ERC20','BEP20'].includes(network) || !toAddress || !txHash) return null;
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;
  const normalizedAddress = network === 'BTC' ? String(toAddress) : String(toAddress).toLowerCase();
  const user = await User.findOne({ [`depositAddresses.${network}`]: normalizedAddress });
  if (!user) return null;

  const existing = await Transaction.findOne({ network, txHash, address: normalizedAddress });
  if (existing) {
    if (network === 'BTC' && existing.status === 'rejected' && /chain reorganization/i.test(existing.note || '')) {
      existing.status = 'pending'; existing.amount = numericAmount; existing.confirmations = Math.max(0, Number(confirmations) || 1);
      existing.note = `On-chain BTC deposit via BTC · re-included after chain reorganization`;
      existing.updatedAt = new Date(); await existing.save();
      startConfirmationTracking(existing._id, txHash, network);
    }
    return existing;
  }
  const required = REQUIRED_CONFIRMATIONS[network];
  let tx;
  try {
    tx = await Transaction.create({
      user: user._id, type: 'deposit', currency, amount: numericAmount,
      status: 'pending', network, txHash, address: normalizedAddress,
      confirmations: Math.max(0, Number(confirmations) || 0), requiredConfirmations: required,
      note: `On-chain ${currency} deposit via ${network}`
    });
  } catch (e) {
    if (e.code === 11000) return Transaction.findOne({ network, txHash });
    throw e;
  }
  console.log(`💰 Deposit detected: ${numericAmount} ${currency} → ${user.username} (${network})`);
  await notify(user._id, 'deposit', 'Deposit detected', `${numericAmount} ${currency} received — awaiting ${required} confirmations`).catch(() => {});
  startConfirmationTracking(tx._id, txHash, network);
  return tx;
}

async function getConfirmations(txHash, network) {
  if (network === 'BTC') {
    if (!BTC_API_KEY) throw new Error('Set ALCHEMY_BTC_API_KEY (or ALCHEMY_API_KEY) to enable Bitcoin confirmation checks');
    const url = `https://bitcoin-mainnet.g.alchemy.com/v2/${encodeURIComponent(BTC_API_KEY)}/api/v2/tx/${encodeURIComponent(txHash)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (response.status === 404) return 0;
    if (!response.ok) throw new Error(`Alchemy Bitcoin API HTTP ${response.status}`);
    const data = await response.json();
    return Math.max(0, Number(data.confirmations) || 0);
  }
  const { ethers } = require('ethers');
  const provider = new ethers.JsonRpcProvider(RPC_URLS[network], undefined, { staticNetwork: true, batchMaxCount: 1 });
  const receipt = await provider.getTransactionReceipt(txHash);
  if (!receipt) return 0;
  const current = await provider.getBlockNumber();
  return Math.max(0, current - receipt.blockNumber + 1);
}

async function applyConfirmation(txId, confirmations) {
  let credited = null;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const tx = await Transaction.findOneAndUpdate(
        { _id: txId, status: 'pending' },
        { $set: { confirmations, updatedAt: new Date() } },
        { new: true, session }
      );
      if (!tx || confirmations < tx.requiredConfirmations) return;
      tx.status = 'completed'; tx.confirmations = confirmations; tx.updatedAt = new Date();
      await tx.save({ session });
      const user = await User.findById(tx.user).session(session);
      if (!user) throw new Error('Deposit owner not found');
      user.set(`balances.${tx.currency}`, Number(user.balances?.[tx.currency] || 0) + tx.amount);
      await user.save({ session });
      credited = { id: user._id, username: user.username, amount: tx.amount, currency: tx.currency };
    });
  } finally { await session.endSession(); }
  if (credited) {
    await notify(credited.id, 'deposit', 'Deposit confirmed', `${credited.amount} ${credited.currency} credited to your wallet`).catch(() => {});
    console.log(`✅ Credited ${credited.amount} ${credited.currency} to ${credited.username}`);
  }
}

function startConfirmationTracking(txId, txHash, network) {
  const key = String(txId);
  if (confirmationTimers.has(key)) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const tx = await Transaction.findById(txId);
      if (!tx || tx.status !== 'pending') { clearInterval(timer); confirmationTimers.delete(key); return; }
      const confirmations = await getConfirmations(txHash, network);
      await applyConfirmation(txId, confirmations);
      const refreshed = await Transaction.findById(txId).select('status');
      if (!refreshed || refreshed.status !== 'pending') { clearInterval(timer); confirmationTimers.delete(key); }
    } catch (e) { logLimited(network, `confirmation check: ${e.message}`); }
    finally { busy = false; }
  };
  const timer = setInterval(tick, network === 'BTC' ? 20000 : 15000);
  timer.unref?.();
  confirmationTimers.set(key, timer);
  tick();
}

async function handleBitcoinReorg({ txHash, toAddress }) {
  const tx = await Transaction.findOne({ network: 'BTC', txHash, address: toAddress });
  if (!tx || tx.status === 'rejected') return;
  const session = await mongoose.startSession();
  let reversed = null;
  try {
    await session.withTransaction(async () => {
      const current = await Transaction.findOne({ _id: tx._id, status: { $in: ['pending','completed'] } }).session(session);
      if (!current) return;
      if (current.status === 'completed') {
        const user = await User.findById(current.user).session(session);
        if (!user) throw new Error('Bitcoin deposit owner not found during reorg reversal');
        user.set(`balances.${current.currency}`, Number(user.balances?.[current.currency] || 0) - current.amount);
        await user.save({ session });
        reversed = { id: user._id, amount: current.amount };
      }
      current.status = 'rejected';
      current.note = `${current.note} · Reversed after Bitcoin chain reorganization`;
      current.updatedAt = new Date();
      await current.save({ session });
    });
  } finally { await session.endSession(); }
  if (reversed) await notify(reversed.id, 'deposit', 'Bitcoin deposit reversed', `${reversed.amount} BTC was reversed because its confirming block was removed`).catch(() => {});
}

async function start() {
  console.log('🔍 Deposit watcher started (BTC + EVM via Alchemy webhooks; no TRON polling)');
  if (!BTC_API_KEY) console.warn('⚠️ Bitcoin webhook can receive events, but ALCHEMY_BTC_API_KEY is required for confirmation tracking.');
  try {
    const pending = await Transaction.find({ network: { $in: ['BTC','ERC20','BEP20'] }, type: 'deposit', status: 'pending', txHash: { $ne: '' } }).select('_id txHash network').lean();
    for (const tx of pending) startConfirmationTracking(tx._id, tx.txHash, tx.network);
  } catch (e) { console.warn('Could not resume pending deposit confirmation checks:', e.message); }
}
function stop() { for (const timer of confirmationTimers.values()) clearInterval(timer); confirmationTimers.clear(); }
module.exports = { start, stop, handleTransfer, startConfirmationTracking, handleBitcoinReorg };
