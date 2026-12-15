const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const CopyTrader = require('../models/CopyTrader');
const CopyRelation = require('../models/CopyRelation');
const User = require('../models/User');
const Settings = require('../models/Settings');
const { auth } = require('../middleware/auth');
const { notify } = require('../middleware/notify');
const { round, getPlatformRate, calcFees, recordFees } = require('../utils/copyFees');
const { realAllocations, withAum } = require('../utils/copyStats');
const TraderApplication = require('../models/TraderApplication');
const router = express.Router();


class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function withTxn(fn) {
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => { out = await fn(session); });
    return out;
  } finally { await session.endSession(); }
}

function sendError(res, e, fallback) {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
  if (e.name === 'CastError') return res.status(404).json({ error: 'Not found' });
  if (e.code === 11000) return res.status(400).json({ error: 'Already following' });
  console.error('copy route error:', e.message);
  return res.status(500).json({ error: fallback });
}

/* Risk score (1–10) from volatility and drawdown of the ROI history plus win rate. */
function computeRisk(t) {
  const h = (t.performanceHistory || []).map(p => Number(p.roi30d)).filter(Number.isFinite);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const win = Number(t.winRate || 0);
  const winPts = win >= 65 ? 0 : win >= 55 ? 1 : win >= 45 ? 1.5 : 2;
  let total;
  if (h.length >= 10) {
    const d = []; for (let i = 1; i < h.length; i++) d.push(h[i] - h[i - 1]);
    const mean = d.reduce((a, b) => a + b, 0) / d.length;
    const vol = Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / d.length);
    let peak = h[0], dd = 0;
    for (const v of h) { peak = Math.max(peak, v); dd = Math.max(dd, peak - v); }
    total = clamp(vol / 2 * 4, 0, 4) + clamp(dd / 30 * 4, 0, 4) + winPts;
  } else {
    const roi = Number(t.roi30d || 0);
    total = 2 + winPts + (roi < 0 ? 2 : 0) + (Math.abs(roi) > 50 ? 2 : 0);
  }
  const score = clamp(Math.round(1 + total * 0.9), 1, 10);
  return { riskScore: score, riskLevel: score <= 3 ? 'Low' : score <= 6 ? 'Medium' : 'High' };
}

/* Stops an active copy: settles any unpaid performance fee, returns allocation + PnL (less fees)
   to the follower's wallet. Atomic, and a copy can only ever be stopped once. */
async function stopCopy(relationId, followerId) {
  return withTxn(async session => {
    const filter = { _id: relationId, active: true };
    if (followerId) filter.follower = followerId;
    const rel = await CopyRelation.findOne(filter).session(session);
    if (!rel) throw new HttpError(404, 'This copy was not found or has already been stopped');
    const trader = await CopyTrader.findById(rel.trader).session(session);
    const fees = trader ? calcFees(rel, trader, await getPlatformRate(trader, session)) : { newProfit: 0, traderFee: 0, platformFee: 0, total: 0 };
    const payout = Math.max(0, round(Number(rel.allocation || 0) + Number(rel.pnl || 0) - fees.total));

    await CopyRelation.updateOne({ _id: rel._id }, { $set: { active: false } }, { session });
    if (trader && fees.total > 0) await recordFees({ session, rel, trader, fees });

    const user = await User.findById(rel.follower).session(session);
    if (!user) throw new HttpError(404, 'User not found');
    user.set('locked.USDT', Math.max(0, round(Number(user.locked?.USDT || 0) - Number(rel.allocation || 0))));
    user.set('balances.USDT', round(Number(user.balances?.USDT || 0) + payout));
    await user.save({ session });

    if (trader) await CopyTrader.updateOne({ _id: trader._id, followers: { $gt: 0 } }, { $inc: { followers: -1 } }, { session });
    return { userId: rel.follower, payout, fees, traderName: trader?.displayName || 'trader' };
  });
}

async function notifyStopped(r) {
  const feeNote = r.fees.total > 0 ? ` after ${r.fees.total.toFixed(2)} USDT in fees` : '';
  await notify(r.userId, 'system', 'Copy trading stopped',
    `${r.payout.toFixed(2)} USDT returned to your wallet${feeNote}`).catch(() => {});
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/* GET all copy traders */
router.get('/', auth, async (req, res) => {
  const [traders, allocations] = await Promise.all([
    CopyTrader.find({ active: true }).select('-performanceHistory').sort({ featured: -1, roi30d: -1 }).lean(),
    realAllocations()
  ]);
  res.json(traders.map(t => withAum(t, allocations)));
});

/* GET my copy relations */
router.get('/my', auth, async (req, res) => {
  const relations = await CopyRelation.find({ follower: req.user._id, active: true })
    .populate('trader', 'displayName bio tier roi30d winRate followers totalTrades performanceFee platformFee featured');
  res.json(relations);
});

/* Platform fee shown to followers before they start copying. */
router.get('/fees', auth, async (req, res) => {
  try {
    const setting = await Settings.findOne({ key: 'copyPlatformFeePercent' }).lean();
    res.json({ platformFeePercent: setting && Number.isFinite(Number(setting.value)) ? Number(setting.value) : null });
  } catch (e) { res.status(500).json({ error: 'Could not load fees' }); }
});

/* Trader profile with risk score. */
router.get('/:id/profile', auth, async (req, res) => {
  try {
    const trader = await CopyTrader.findOne({ _id: req.params.id, active: true })
      .select('displayName bio tier roi30d winRate followers totalTrades performanceFee platformFee featured aumBase performanceHistory').lean();
    if (!trader) return res.status(404).json({ error: 'Trader not found' });
    const risk = computeRisk(trader);
    delete trader.performanceHistory;
    res.json({ ...withAum(trader, await realAllocations()), ...risk });
  } catch (e) { res.status(400).json({ error: 'Invalid trader' }); }
});

router.get('/:id/history', auth, async (req, res) => {
  try {
    const days = [30, 90, 180].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const trader = await CopyTrader.findOne({ _id: req.params.id, active: true }).select('performanceHistory roi30d');
    if (!trader) return res.status(404).json({ error: 'Trader not found' });
    const since = new Date(); since.setDate(since.getDate() - days + 1);
    let points = (trader.performanceHistory || []).filter(p => new Date(p.date) >= since).map(p => ({ date: p.date, roi: p.roi30d }));
    if (!points.length) points = [{ date: new Date(), roi: trader.roi30d }];
    res.json({ days, points });
  } catch (e) { res.status(400).json({ error: 'Could not load trader history' }); }
});

/* POST follow a trader — balance check, debit and relation are one atomic transaction */
router.post('/follow/:traderId', auth, async (req, res) => {
  try {
    const amt = round(req.body.allocation);
    if (!Number.isFinite(amt) || amt < 10) return res.status(400).json({ error: 'Minimum allocation is 10 USDT' });
    if (amt > 1e9) return res.status(400).json({ error: 'Invalid allocation' });

    const { relation, trader } = await withTxn(async session => {
      const trader = await CopyTrader.findOne({ _id: req.params.traderId, active: true }).session(session);
      if (!trader) throw new HttpError(404, 'Trader not found');

      const existing = await CopyRelation.findOne({ follower: req.user._id, trader: trader._id }).session(session);
      if (existing && existing.active) throw new HttpError(400, 'Already following');

      const debit = await User.updateOne(
        { _id: req.user._id, 'balances.USDT': { $gte: amt } },
        { $inc: { 'balances.USDT': -amt, 'locked.USDT': amt } }, { session });
      if (!debit.modifiedCount) throw new HttpError(400, 'Insufficient USDT');

      let relation;
      if (existing) {
        await CopyRelation.updateOne({ _id: existing._id }, { $set: {
          allocation: amt, active: true, autoCopy: true, pnl: 0, highWaterMark: 0, lastTraderRoi: trader.roi30d
        } }, { session });
        relation = await CopyRelation.findById(existing._id).session(session);
      } else {
        [relation] = await CopyRelation.create([{
          follower: req.user._id, trader: trader._id, allocation: amt, lastTraderRoi: trader.roi30d
        }], { session });
      }
      await CopyTrader.updateOne({ _id: trader._id }, { $inc: { followers: 1 } }, { session });
      return { relation, trader };
    });

    await notify(req.user._id, 'system', 'Copy trading started',
      `You are now copying ${trader.displayName} with ${amt} USDT`).catch(() => {});
    res.json(relation);
  } catch (e) { sendError(res, e, 'Could not start copying. Please try again.'); }
});

/* POST unfollow — settles any outstanding performance fee, then returns funds exactly once */
router.post('/unfollow/:relationId', auth, async (req, res) => {
  try {
    const result = await stopCopy(req.params.relationId, req.user._id);
    await notifyStopped(result);
    res.json({ ok: true, returned: result.payout, fees: result.fees.total });
  } catch (e) { sendError(res, e, 'Could not stop copying. Please try again.'); }
});

/* POST seed traders — admin only */
router.post('/seed', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin only' });
    }

    const force = req.query.force === 'true';

    if (force) {
      await CopyTrader.deleteMany({});
    } else {
      const existing = await CopyTrader.countDocuments();
      if (existing > 0) {
        return res.json({
          message: 'Already seeded',
          count: existing,
          hint: 'Use ?force=true to reset and reseed'
        });
      }
    }

    const traders = await CopyTrader.insertMany([
      { displayName: 'Alpha Whale',    bio: 'Swing trader focusing on BTC/ETH breakouts',
        tier: 'diamond', roi30d: 42.5, winRate: 71, followers: 1284, totalTrades: 892, featured: true },
      { displayName: 'DeFi Degen',     bio: 'Altcoin hunter. High risk, high reward',
        tier: 'gold',    roi30d: 28.3, winRate: 63, followers: 674, totalTrades: 1203, featured: true },
      { displayName: 'Steady Eddie',   bio: 'Conservative BTC accumulation strategy',
        tier: 'silver',  roi30d: 12.1, winRate: 78, followers: 312, totalTrades: 445 },
      { displayName: 'Momentum Mike',  bio: 'Breakout scalper on SOL/BNB',
        tier: 'gold',    roi30d: 22.8, winRate: 58, followers: 891, totalTrades: 2104 },
      { displayName: 'Patient Paul',   bio: 'Long-term holder, low frequency',
        tier: 'bronze',  roi30d: 6.4,  winRate: 82, followers: 156, totalTrades: 87 },
      { displayName: 'Scalpel Sarah',  bio: 'Intraday trader with tight stops',
        tier: 'diamond', roi30d: 38.7, winRate: 66, followers: 2103, totalTrades: 4521 }
    ]);

    res.json({ message: 'Seeded', count: traders.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST populate — generate 100+ realistic traders (admin only) */
router.post('/populate', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin only' });
    }

    const count = Math.min(Number(req.query.count) || 100, 250);

    const FIRST = ['Alex','Sam','Jordan','Taylor','Morgan','Casey','Riley','Jamie','Avery','Quinn',
      'Kai','Noor','Zara','Omar','Mia','Leo','Nia','Ravi','Sara','Theo','Ivy','Ezra','Luna',
      'Priya','Diego','Anya','Kofi','Yuki','Hana','Rami','Akio','Nora','Idris','Lina','Mateo','Ade',
      'Zoe','Ivan','Fatima','Oscar','Nina','Hugo','Elif','Jonas','Amara','Kenji','Salma','Rico','Leila'];
    const LAST = ['Trader','Capital','Alpha','Delta','Prime','Edge','Quant','Rocket','Bear','Bull',
      'Scalper','Swing','Whale','Flow','Ventures','Signal','Chart','Byte','Node','Fund','Hunter',
      'Pulse','Wave','Momentum','Trend','Stack','Gain','Yield','Lever','Spot'];
    const SUFFIX = ['','_fx','Trade','_pro','X','_capital','_labs','_v2','',''];
    const BIOS = [
      'Systematic trend follower focused on BTC and ETH breakouts.',
      'Altcoin hunter with a bias toward early momentum plays.',
      'Risk-managed swing trader using volume confirmation.',
      'Intraday scalper on the SOL/BNB rotation.',
      'Long-biased accumulator with multi-month horizons.',
      'Mean-reversion trader focused on high-volatility altcoins.',
      'Breakout specialist on large-cap crypto.',
      'Quant-driven trader using momentum and volatility filters.',
      'Conservative portfolio approach with tight risk limits.',
      'Event-driven trader playing major market catalysts.',
      'Grid bot manager with automated rebalancing.',
      'Macro-aligned swing trader playing crypto cycles.',
      'Order-flow focused trader watching liquidations.',
      'Delta-neutral carry strategy with USDT lending.',
      'Momentum scalper with 1m and 5m timeframes.',
      'Range trader on sideways markets and consolidation.',
      'Volatility premium collector via options and spot.',
      'Narrative-driven trader following narrative rotation.'
    ];
    const TIERS = ['bronze','bronze','silver','silver','gold','gold','diamond'];

    function rnd(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
    function rndBetween(a, b, dec = 2) { return +(Math.random() * (b - a) + a).toFixed(dec); }

    const toInsert = [];
    const seen = new Set();
    let attempts = 0;

    while (toInsert.length < count && attempts < count * 10) {
      attempts++;
      const name = `${rnd(FIRST)} ${rnd(LAST)}${rnd(SUFFIX)}`;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());

      const tier = rnd(TIERS);
      const roi30d = tier === 'diamond' ? rndBetween(25, 65)
                   : tier === 'gold'    ? rndBetween(12, 38)
                   : tier === 'silver'  ? rndBetween(4, 18)
                   :                       rndBetween(-3, 8);
      const winRate = tier === 'diamond' ? rndBetween(64, 82, 0)
                   : tier === 'gold'    ? rndBetween(56, 74, 0)
                   : tier === 'silver'  ? rndBetween(48, 66, 0)
                   :                       rndBetween(40, 58, 0);
      const totalTrades = Math.floor(Math.random() * 4000) + 50;
      const [fMin, fMax] = { diamond: [1200, 4500], gold: [500, 2200], silver: [150, 900], bronze: [10, 250] }[tier] || [10, 250];
      const followers = fMin + Math.floor(Math.random() * (fMax - fMin));

      toInsert.push({
        displayName: name,
        bio: rnd(BIOS),
        tier,
        roi30d,
        winRate,
        totalTrades,
        followers,
        performanceFee: tier === 'diamond' ? 15 : 10,
        platformFee: 2,
        featured: tier === 'diamond' && Math.random() > 0.7,
        active: true
      });
    }

    const inserted = await CopyTrader.insertMany(toInsert, { ordered: false });

    res.json({
      message: `Generated ${inserted.length} traders`,
      count: inserted.length,
      total: await CopyTrader.countDocuments()
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* GET all copy relations — admin only */
router.get('/admin/relations', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const relations = await CopyRelation.find()
      .populate('follower', 'username email')
      .populate('trader', 'displayName tier performanceFee platformFee roi30d winRate followers totalTrades bio')
      .sort({ createdAt: -1 });
    res.json(relations);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* GET copy trading stats — admin only */
router.get('/admin/stats', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const activeRelations = await CopyRelation.countDocuments({ active: true });
    const totalAllocatedAgg = await CopyRelation.aggregate([
      { $match: { active: true } },
      { $group: { _id: null, total: { $sum: '$allocation' } } }
    ]);
    const traders = await CopyTrader.countDocuments({ active: true });
    const totalFollowersAgg = await CopyTrader.aggregate([
      { $match: { active: true } },
      { $group: { _id: null, total: { $sum: '$followers' } } }
    ]);
    res.json({
      activeRelations,
      totalAllocated: totalAllocatedAgg[0]?.total || 0,
      traders,
      totalFollowers: totalFollowersAgg[0]?.total || 0
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* GET profit-sharing totals — admin only */
router.get('/admin/fees', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const totalTraderFees = await CopyRelation.aggregate([
      { $group: { _id: null, total: { $sum: '$traderFees' } } }
    ]);
    const totalPlatformFees = await CopyRelation.aggregate([
      { $group: { _id: null, total: { $sum: '$platformFees' } } }
    ]);
    const topTraders = await CopyTrader.find({ totalEarned: { $gt: 0 } })
      .sort({ totalEarned: -1 })
      .limit(10)
      .select('displayName tier totalEarned followers');

    res.json({
      totalTraderFees: totalTraderFees[0]?.total || 0,
      totalPlatformFees: totalPlatformFees[0]?.total || 0,
      topTraders
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST force-stop a copy relation — admin only (same settlement path as a user stop) */
router.post('/admin/relations/:id/stop', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const result = await stopCopy(req.params.id, null);
    await notifyStopped(result);
    res.json({ ok: true, returned: result.payout, fees: result.fees.total });
  } catch (e) { sendError(res, e, 'Could not stop this copy'); }
});

/* Global copy platform fee — admin only. */
router.get('/admin/platform-fee', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const setting = await Settings.findOne({ key: 'copyPlatformFeePercent' }).lean();
    res.json({ platformFeePercent: setting ? Number(setting.value) : 2 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/platform-fee', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const fee = Number(req.body.platformFeePercent);
    if (!Number.isFinite(fee) || fee < 0 || fee > 20) return res.status(400).json({ error: 'Platform fee must be between 0 and 20%' });
    await Settings.findOneAndUpdate({ key: 'copyPlatformFeePercent' }, { $set: { value: fee } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    res.json({ platformFeePercent: fee });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Edit a specific active copy's PnL and/or the linked trader's displayed stats. */
router.post('/admin/relations/:id/edit', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const rel = await CopyRelation.findById(req.params.id).populate('trader');
    if (!rel) return res.status(404).json({ error: 'Copy relation not found' });
    const { pnl, roi30d, winRate, followers, totalTrades } = req.body;
    if (pnl !== undefined) {
      const value = Number(pnl);
      if (!Number.isFinite(value) || Math.abs(value) > 1000000000) return res.status(400).json({ error: 'Invalid PnL value' });
      rel.pnl = Number(value.toFixed(8));
      await rel.save();
    }
    const stats = {};
    if (roi30d !== undefined) { const v = Number(roi30d); if (!Number.isFinite(v) || v < -100 || v > 1000) return res.status(400).json({ error: 'ROI must be between -100% and 1000%' }); stats.roi30d = v; }
    if (winRate !== undefined) { const v = Number(winRate); if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ error: 'Win rate must be between 0 and 100%' }); stats.winRate = v; }
    if (followers !== undefined) { const v = Number(followers); if (!Number.isInteger(v) || v < 0 || v > 100000000) return res.status(400).json({ error: 'Followers must be a non-negative whole number' }); stats.followers = v; }
    if (totalTrades !== undefined) { const v = Number(totalTrades); if (!Number.isInteger(v) || v < 0 || v > 100000000) return res.status(400).json({ error: 'Trades must be a non-negative whole number' }); stats.totalTrades = v; }
    if (Object.keys(stats).length) {
      if (!rel.trader) return res.status(400).json({ error: 'Linked trader not found' });
      const trader = rel.trader;
      // Changing followers re-anchors AUM so it keeps the same amount per follower and the edit sticks.
      if (stats.followers !== undefined && !trader.user && trader.aumSeeded && trader.followersAnchor > 0 && trader.aumAnchor > 0) {
        const perFollower = trader.aumAnchor / trader.followersAnchor;
        trader.followersAnchor = Math.max(1, stats.followers);
        trader.aumAnchor = round(perFollower * trader.followersAnchor);
        trader.aumBase = trader.aumAnchor;
      }
      Object.assign(trader, stats);
      if (stats.roi30d !== undefined) {
        trader.performanceHistory = trader.performanceHistory || [];
        const today = new Date(); today.setHours(12, 0, 0, 0);
        const last = trader.performanceHistory[trader.performanceHistory.length - 1];
        if (last && new Date(last.date).toDateString() === today.toDateString()) last.roi30d = stats.roi30d;
        else trader.performanceHistory.push({ date: today, roi30d: stats.roi30d });
        if (trader.performanceHistory.length > 180) trader.performanceHistory = trader.performanceHistory.slice(-180);
      }
      await trader.save();
      // An admin-set ROI is a new displayed baseline, not an automatic gain/loss event.
      if (stats.roi30d !== undefined) {
        await CopyRelation.updateMany({ trader: trader._id, active: true }, { $set: { lastTraderRoi: stats.roi30d } });
      }
    }
    res.json({ relation: rel, trader: rel.trader });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST import traders from CSV — admin only */
router.post('/import', auth, upload.single('file'), async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const csv = req.file.buffer.toString('utf-8');
    const lines = csv.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return res.status(400).json({ error: 'CSV must have header + data' });

    const header = lines[0].split(',').map(h => h.trim().toLowerCase());
    const required = ['displayname', 'bio', 'tier', 'roi30d', 'winrate'];
    for (const col of required) {
      if (!header.includes(col)) {
        return res.status(400).json({
          error: `Missing required column: ${col}. Required: ${required.join(', ')}`
        });
      }
    }

    const idx = col => header.indexOf(col);
    const validTiers = ['bronze', 'silver', 'gold', 'diamond'];

    const toInsert = [];
    const errors = [];

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map(c => c.trim());
      const name = cols[idx('displayname')];
      if (!name) { errors.push(`Line ${i + 1}: empty displayName`); continue; }

      const tier = cols[idx('tier')]?.toLowerCase();
      if (!validTiers.includes(tier)) {
        errors.push(`Line ${i + 1}: invalid tier "${tier}"`);
        continue;
      }

      toInsert.push({
        displayName: name,
        bio: cols[idx('bio')] || '',
        tier,
        roi30d: Number(cols[idx('roi30d')]) || 0,
        winRate: Number(cols[idx('winrate')]) || 0,
        followers: header.includes('followers') ? (Number(cols[idx('followers')]) || 0) : 0,
        totalTrades: header.includes('totaltrades') ? (Number(cols[idx('totaltrades')]) || 0) : 0,
        performanceFee: header.includes('performancefee') ? (Number(cols[idx('performancefee')]) || 10) : 10,
        platformFee: header.includes('platformfee') ? (Number(cols[idx('platformfee')]) || 2) : 2,
        ...(header.includes('aum') && Number(cols[idx('aum')]) > 0 ? {
          // Optional: set the AUM this trader starts from; otherwise it is derived from followers and tier
          aumBase: Number(cols[idx('aum')]), aumAnchor: Number(cols[idx('aum')]), aumSeeded: true,
          followersAnchor: Math.max(1, Number(cols[idx('followers')]) || 1), nextAumAt: new Date(Date.now() + 5000 + Math.random() * 60000)
        } : {}),
        active: true
      });
    }

    if (!toInsert.length) {
      return res.status(400).json({ error: 'No valid rows to import', errors });
    }

    const inserted = await CopyTrader.insertMany(toInsert, { ordered: false });

    res.json({
      message: `Imported ${inserted.length} traders`,
      count: inserted.length,
      errors,
      total: await CopyTrader.countDocuments()
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* POST set profit-sharing fee for a trader — admin only */
router.post('/admin/traders/:id/fees', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const { performanceFee, platformFee } = req.body;
    const perf = Number(performanceFee);
    const plat = Number(platformFee);
    if (perf < 0 || perf > 50) return res.status(400).json({ error: 'Performance fee must be 0–50%' });
    if (plat < 0 || plat > 20) return res.status(400).json({ error: 'Platform fee must be 0–20%' });

    const trader = await CopyTrader.findByIdAndUpdate(
      req.params.id,
      { performanceFee: perf, platformFee: plat },
      { new: true }
    );
    if (!trader) return res.status(404).json({ error: 'Trader not found' });
    res.json(trader);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST adjust copy relation PnL — admin only (support) */
router.post('/admin/relations/:id/adjust', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const { amount, reason } = req.body;
    const amt = Number(amount);
    if (!amt) return res.status(400).json({ error: 'Amount required' });

    const rel = await CopyRelation.findById(req.params.id).populate('trader');
    if (!rel) return res.status(404).json({ error: 'Relation not found' });

        rel.pnl = (rel.pnl || 0) + amt;
    await rel.save();

    res.json({ relation: rel, adjustment: amt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ============================================================
   BECOME A TRADER
   ============================================================ */
const TRADER_LIMITS = { minFee: 5, maxFee: 20, bioMin: 20, bioMax: 300, nameMin: 3, nameMax: 24 };
const adminOnly = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function traderSummary(trader) {
  const allocations = await realAllocations();
  const t = withAum(trader.toObject ? trader.toObject() : trader, allocations);
  return {
    _id: t._id, displayName: t.displayName, bio: t.bio, tier: t.tier, roi30d: t.roi30d, winRate: t.winRate,
    followers: t.followers, totalTrades: t.totalTrades, performanceFee: t.performanceFee, aum: t.aum,
    totalEarned: round(trader.totalEarned || 0), active: trader.active, createdAt: trader.createdAt
  };
}

/* My eligibility, application and (if approved) trader profile */
router.get('/trader/status', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('kycStatus twoFA');
    const [application, trader, setting] = await Promise.all([
      TraderApplication.findOne({ user: req.user._id }).sort({ createdAt: -1 }).lean(),
      CopyTrader.findOne({ user: req.user._id }),
      Settings.findOne({ key: 'copyPlatformFeePercent' }).lean()
    ]);
    const requirements = { kyc: user.kycStatus === 'verified', kycStatus: user.kycStatus, twoFA: !!user.twoFA };
    res.json({
      requirements, eligible: requirements.kyc && requirements.twoFA, limits: TRADER_LIMITS,
      platformFeePercent: setting && Number.isFinite(Number(setting.value)) ? Number(setting.value) : null,
      application: application ? {
        status: application.status, displayName: application.displayName, adminNote: application.adminNote,
        performanceFee: application.performanceFee, createdAt: application.createdAt, reviewedAt: application.reviewedAt
      } : null,
      trader: trader ? await traderSummary(trader) : null
    });
  } catch (e) { res.status(500).json({ error: 'Could not load your trader status' }); }
});

router.post('/trader/apply', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('kycStatus twoFA');
    if (user.kycStatus !== 'verified') return res.status(400).json({ error: 'Verify your identity before applying' });
    if (!user.twoFA) return res.status(400).json({ error: 'Enable two-factor authentication before applying' });
    if (await CopyTrader.exists({ user: req.user._id })) return res.status(400).json({ error: 'You already have a trader profile' });
    if (await TraderApplication.exists({ user: req.user._id, status: 'pending' })) return res.status(400).json({ error: 'You already have an application under review' });

    const displayName = String(req.body.displayName || '').replace(/\s+/g, ' ').trim();
    const bio = String(req.body.bio || '').trim();
    const strategy = String(req.body.strategy || '');
    const experience = String(req.body.experience || '');
    const markets = String(req.body.markets || '').trim().slice(0, 80);
    const fee = Number(req.body.performanceFee);

    if (displayName.length < TRADER_LIMITS.nameMin || displayName.length > TRADER_LIMITS.nameMax) return res.status(400).json({ error: `Trader name must be ${TRADER_LIMITS.nameMin}–${TRADER_LIMITS.nameMax} characters` });
    if (!/^[A-Za-z0-9 ._-]+$/.test(displayName)) return res.status(400).json({ error: 'Trader name can only contain letters, numbers, spaces, dots, dashes and underscores' });
    if (bio.length < TRADER_LIMITS.bioMin || bio.length > TRADER_LIMITS.bioMax) return res.status(400).json({ error: `Describe your strategy in ${TRADER_LIMITS.bioMin}–${TRADER_LIMITS.bioMax} characters` });
    if (!['swing', 'scalping', 'long-term', 'mixed'].includes(strategy)) return res.status(400).json({ error: 'Choose a trading style' });
    if (!['<1', '1-3', '3-5', '5+'].includes(experience)) return res.status(400).json({ error: 'Choose your experience level' });
    if (!Number.isInteger(fee) || fee < TRADER_LIMITS.minFee || fee > TRADER_LIMITS.maxFee) return res.status(400).json({ error: `Performance fee must be a whole number from ${TRADER_LIMITS.minFee}% to ${TRADER_LIMITS.maxFee}%` });
    if (req.body.agree !== true) return res.status(400).json({ error: 'You must accept the trader terms' });

    const nameRx = new RegExp('^' + escapeRegex(displayName) + '$', 'i');
    if (await CopyTrader.exists({ displayName: nameRx }) || await TraderApplication.exists({ displayName: nameRx, status: 'pending' }))
      return res.status(400).json({ error: 'That trader name is already taken' });

    await TraderApplication.create({ user: req.user._id, displayName, bio, strategy, experience, markets, performanceFee: fee });
    await notify(req.user._id, 'system', 'Trader application received', 'Our team will review your application and notify you of the decision.').catch(() => {});
    res.status(201).json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Could not submit your application. Please try again.' }); }
});

/* Approved traders can update their public description */
router.put('/trader/profile', auth, async (req, res) => {
  try {
    const bio = String(req.body.bio || '').trim();
    if (bio.length < TRADER_LIMITS.bioMin || bio.length > TRADER_LIMITS.bioMax) return res.status(400).json({ error: `Description must be ${TRADER_LIMITS.bioMin}–${TRADER_LIMITS.bioMax} characters` });
    const trader = await CopyTrader.findOneAndUpdate({ user: req.user._id }, { $set: { bio } }, { new: true });
    if (!trader) return res.status(404).json({ error: 'You do not have a trader profile' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Could not update your profile' }); }
});

/* ---- admin review ---- */
router.get('/admin/applications', auth, adminOnly, async (req, res) => {
  try {
    const filter = req.query.status && req.query.status !== 'all' ? { status: String(req.query.status) } : {};
    const list = await TraderApplication.find(filter).sort({ createdAt: -1 }).limit(100).populate('user', 'username email kycStatus twoFA createdAt').lean();
    res.json(list);
  } catch (e) { res.status(500).json({ error: 'Could not load applications' }); }
});

router.post('/admin/applications/:id/approve', auth, adminOnly, async (req, res) => {
  try {
    const result = await withTxn(async session => {
      const app = await TraderApplication.findOne({ _id: req.params.id, status: 'pending' }).session(session);
      if (!app) throw new HttpError(404, 'Application not found or already reviewed');
      const nameRx = new RegExp('^' + escapeRegex(app.displayName) + '$', 'i');
      if (await CopyTrader.exists({ displayName: nameRx }).session(session)) throw new HttpError(400, 'A trader with this name already exists');
      if (await CopyTrader.exists({ user: app.user }).session(session)) throw new HttpError(400, 'This user already has a trader profile');
      await CopyTrader.create([{ user: app.user, displayName: app.displayName, bio: app.bio, tier: 'bronze', performanceFee: app.performanceFee, platformFee: 2 }], { session });
      app.status = 'approved'; app.reviewedBy = req.user._id; app.reviewedAt = new Date(); app.adminNote = String(req.body.note || '').slice(0, 300);
      await app.save({ session });
      return app;
    });
    await notify(result.user, 'system', 'You are now a trader', `${result.displayName} is live. Followers can now start copying you.`).catch(() => {});
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'Could not approve this application'); }
});

router.post('/admin/applications/:id/reject', auth, adminOnly, async (req, res) => {
  try {
    const note = String(req.body.note || '').trim().slice(0, 300);
    if (note.length < 5) return res.status(400).json({ error: 'Add a short reason for the applicant' });
    const app = await TraderApplication.findOneAndUpdate({ _id: req.params.id, status: 'pending' },
      { $set: { status: 'rejected', adminNote: note, reviewedBy: req.user._id, reviewedAt: new Date() } }, { new: true });
    if (!app) return res.status(404).json({ error: 'Application not found or already reviewed' });
    await notify(app.user, 'system', 'Trader application update', `Your application was not approved. Reason: ${note}`).catch(() => {});
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'Could not reject this application'); }
});

module.exports = router;
