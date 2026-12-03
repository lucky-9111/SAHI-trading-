/** Chart indicators for the index chart, computed in the browser from the candles (no extra data). */

/** Bollinger Bands: middle = simple average of the last `n` closes, upper / lower = middle +/- k standard deviations (population). null until n closes. */
export function bollinger(closes: number[], n = 20, k = 2): ({ mid: number; upper: number; lower: number } | null)[] {
  return closes.map((_, i) => {
    if (i < n - 1) return null
    const w = closes.slice(i - n + 1, i + 1)
    const mid = w.reduce((a, b) => a + b, 0) / n
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / n)
    return { mid, upper: mid + k * sd, lower: mid - k * sd }
  })
}

/** RSI (Wilder): the first average gain / loss is the simple average of the first `n` changes, then each is smoothed as (prev x (n-1) + now) / n.
 * 100 when there was no loss at all. null until n changes. */
export function rsi(closes: number[], n = 14): (number | null)[] {
  const out: (number | null)[] = closes.map(() => null)
  if (closes.length <= n) return out
  let gain = 0, loss = 0
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1]
    if (d > 0) gain += d; else loss -= d
  }
  gain /= n; loss /= n
  const val = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss))
  out[n] = val()
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1]
    gain = (gain * (n - 1) + Math.max(d, 0)) / n
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n
    out[i] = val()
  }
  return out
}

/** A regular RSI divergence between two pivots: bullish = price makes a lower low while RSI makes a higher low,
 *  bearish = price makes a higher high while RSI makes a lower high. `from` / `to` are bar indexes, values are the RSI at them. */
export interface Divergence { kind: "bull" | "bear"; from: number; to: number; fromValue: number; toValue: number }

/** Same rules as TradingView's built-in "RSI Divergence Indicator": pivots need `left` bars on the left and `right` bars on the right,
 *  and the previous pivot must be `minGap`..`maxGap` bars back. Only confirmed pivots (with `right` bars after them) count. */
export function rsiDivergences(lows: number[], highs: number[], r: (number | null)[], left = 5, right = 5, minGap = 5, maxGap = 60): Divergence[] {
  const isPivot = (i: number, low: boolean) => {
    const v = r[i]
    if (v == null || i - left < 0 || i + right >= r.length) return false
    for (let k = i - left; k <= i + right; k++) {
      if (k === i) continue
      const w = r[k]
      if (w == null) return false
      if (low ? w < v : w > v) return false
      if (k > i && w === v) return false          // the later of two equal values is the pivot
    }
    return true
  }
  const out: Divergence[] = []
  let lastLow = -1, lastHigh = -1
  for (let i = left; i < r.length - right; i++) {
    if (isPivot(i, true)) {
      if (lastLow >= 0 && i - lastLow >= minGap && i - lastLow <= maxGap && r[i]! > r[lastLow]! && lows[i] < lows[lastLow])
        out.push({ kind: "bull", from: lastLow, to: i, fromValue: r[lastLow]!, toValue: r[i]! })
      lastLow = i
    }
    if (isPivot(i, false)) {
      if (lastHigh >= 0 && i - lastHigh >= minGap && i - lastHigh <= maxGap && r[i]! < r[lastHigh]! && highs[i] > highs[lastHigh])
        out.push({ kind: "bear", from: lastHigh, to: i, fromValue: r[lastHigh]!, toValue: r[i]! })
      lastHigh = i
    }
  }
  return out
}
