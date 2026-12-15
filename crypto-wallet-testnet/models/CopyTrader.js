const mongoose = require('mongoose');

const copyTraderSchema = new mongoose.Schema({
  user:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  displayName: { type: String, required: true },
  bio:         { type: String, default: '' },
  tier:        { type: String, enum: ['bronze', 'silver', 'gold', 'diamond'], default: 'bronze' },
  roi30d:      { type: Number, default: 0 },
  winRate:     { type: Number, default: 0 },
  followers:   { type: Number, default: 0 },
  totalTrades: { type: Number, default: 0 },
  featured:    { type: Boolean, default: false },
  active:      { type: Boolean, default: true },

  performanceFee: { type: Number, default: 10 },
  platformFee:    { type: Number, default: 2 },
  totalEarned:    { type: Number, default: 0 },          // performance fees actually paid to this trader
  aumBase:        { type: Number, default: 0 },          // assets under management from the trader's wider audience
  aumSeeded:      { type: Boolean, default: false },
  aumAnchor:      { type: Number, default: 0 },          // the AUM this trader gravitates around (scales with followers)
  followersAnchor:{ type: Number, default: 0 },          // follower count when the anchor was set; keeps follower drift bounded
  nextAumAt:      { type: Date,   default: null },       // when the audience AUM next changes (randomised per trader)
  performanceHistory: [{ date: { type: Date, required: true }, roi30d: { type: Number, required: true } }],

  createdAt:   { type: Date, default: Date.now }
});

module.exports = mongoose.model('CopyTrader', copyTraderSchema);