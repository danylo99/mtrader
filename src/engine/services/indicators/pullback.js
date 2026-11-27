const logger = require('../../logger');
const {
  _calculateSMA,
  calculateRMA,
} = require('./helpers');

function _calculateSampleStdDev(values, period, mean) {
  const meanArr = mean || _calculateSMA(values, period);
  const result = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let sumSq = 0;
    for (let j = 0; j < period; j++) {
      const diff = values[i - period + 1 + j] - meanArr[i];
      sumSq += diff * diff;
    }
    result[i] = Math.sqrt(sumSq / (period - 1));
  }
  return result;
}

function checkPullback(candles, params = {}) {
  try {
    const {
      symbol = 'unknown',
      timeframe = 'unknown',
      source = 'screener',
      barsPerHour2 = 16,
      macroAtrLen = 10,
      macroMult = 3.0,
      zLength = 200,
      zLowerBand = -2.0,
    } = params;

    const length = candles.length;
    const minRequired = barsPerHour2 + macroAtrLen + zLength;
    if (length < minRequired) {
      return { met: false, error: `Insufficient data for Pullback calculation, need ${minRequired} bars` };
    }

    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const closes = candles.map(c => c.close);

    // ── Step 1: Rolling window high/low over barsPerHour2 (matches Pine ta.highest/ta.lowest) ──
    const rollingHighs = new Array(length).fill(null);
    const rollingLows = new Array(length).fill(null);
    for (let i = barsPerHour2 - 1; i < length; i++) {
      let maxH = -Infinity, minL = Infinity;
      const start = i - barsPerHour2 + 1;
      for (let j = start; j <= i; j++) {
        if (highs[j] > maxH) maxH = highs[j];
        if (lows[j] < minL) minL = lows[j];
      }
      rollingHighs[i] = maxH;
      rollingLows[i] = minL;
    }

    // ── Step 2: Synthetic TR (only valid from index barsPerHour2 onward, since close[16] needs 16 bars of history) ──
    const validTr = [];
    const validTrIdx = [];
    for (let i = barsPerHour2; i < length; i++) {
      const prevClose = closes[i - barsPerHour2];
      validTr.push(Math.max(
        rollingHighs[i] - rollingLows[i],
        Math.abs(rollingHighs[i] - prevClose),
        Math.abs(rollingLows[i] - prevClose)
      ));
      validTrIdx.push(i);
    }

    // RMA on valid (non-null) TR values only
    const validAtr = calculateRMA(validTr, macroAtrLen);

    // Map ATR back to full-length array with nulls where TR was invalid
    const syntheticATR = new Array(length).fill(null);
    for (let k = 0; k < validTrIdx.length; k++) {
      syntheticATR[validTrIdx[k]] = validAtr[k];
    }

    // ── Step 3: Synthetic SuperTrend on every raw bar (matching Pine logic) ──
    const synthDirArr = new Array(length).fill(0);
    const synthStLineArr = new Array(length).fill(null);

    let prevDir = 1;  // Pine: var int synth_dir_2 = 1
    let prevStLine = null;

    for (let i = 0; i < length; i++) {
      if (syntheticATR[i] === null || rollingHighs[i] === null) continue;

      const hl2 = (rollingHighs[i] + rollingLows[i]) / 2;
      let upBand = hl2 - macroMult * syntheticATR[i];
      let dnBand = hl2 + macroMult * syntheticATR[i];

      // Pine band adjustment: uses close[1] vs synth_st_line_2[1]
      if (i > 0 && prevStLine !== null) {
        const prevClose = closes[i - 1];
        if (prevClose > prevStLine) {
          upBand = Math.max(upBand, prevStLine);
        }
        if (prevClose < prevStLine) {
          dnBand = Math.min(dnBand, prevStLine);
        }
      }

      let dir = prevDir;
      if (prevDir === 1 && closes[i] > dnBand) {
        dir = -1;
      } else if (prevDir === -1 && closes[i] < upBand) {
        dir = 1;
      }

      const stLine = dir === -1 ? upBand : dnBand;

      synthDirArr[i] = dir;
      synthStLineArr[i] = stLine;

      prevDir = dir;
      prevStLine = stLine;
    }

    // ── Step 4: Raw log wick distance ──
    const rawWickDist = new Array(length).fill(null);
    for (let i = 0; i < length; i++) {
      const dir = synthDirArr[i];
      const stLine = synthStLineArr[i];
      if (dir === 0 || stLine === null) continue;
      if (dir === -1 && lows[i] > 0) {
        rawWickDist[i] = Math.log(lows[i] / stLine);
      } else if (dir === 1 && highs[i] > 0) {
        rawWickDist[i] = Math.log(stLine / highs[i]);
      }
    }

    // ── Step 5: Rolling Z-Score (SMA mean, sample stddev to match Pine ta.stdev) ──
    const zMean = _calculateSMA(rawWickDist, zLength);
    const zStd = _calculateSampleStdDev(rawWickDist, zLength, zMean);

    const lastIdx = length - 1;
    const lastSynthDir = synthDirArr[lastIdx];
    const lastSynthStLine = synthStLineArr[lastIdx];
    const lastRawWickDist = rawWickDist[lastIdx];
    const lastZMean = zMean[lastIdx];
    const lastZStd = zStd[lastIdx];

    let zScore = 0;
    if (lastZMean !== null && lastZStd !== null && lastZStd !== 0 && lastRawWickDist !== null) {
      zScore = (lastRawWickDist - lastZMean) / lastZStd;
    }

    let signal = 'none';
    let met = false;
    let sl_price = null;

    const qualifies = lastRawWickDist !== null
      && lastZMean !== null
      && lastZStd !== null
      && lastZStd !== 0
      && zScore < zLowerBand;

    if (qualifies) {
      met = true;
      sl_price = lastSynthStLine;
      if (lastSynthDir === -1) {
        signal = 'pullback_long';
      } else if (lastSynthDir === 1) {
        signal = 'pullback_short';
      }
    }

    return {
      met,
      signal,
      price: closes[length - 1],
      sl_price,
      details: {
        synthDir: lastSynthDir,
        zScore,
        zMean: lastZMean,
        zStd: lastZStd,
        rawWickDist: lastRawWickDist,
        slPrice: lastSynthStLine,
        signalStatus: met ? 'triggered' : 'none',
      }
    };
  } catch (error) {
    logger.error('Error checking Pullback:', error);
    return { met: false, error: error.message };
  }
}

module.exports = { checkPullback };
