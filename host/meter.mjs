// Prices are integer millionths of a US dollar per million tokens. Round once
// per model request. This is a local estimate, not the vendor's final invoice.
const unit = 1000000n
const positive = value => Number.isSafeInteger(value) && value > 0
const nonNegative = value => Number.isSafeInteger(value) && value >= 0

export function estimate(price, input, output, cachedInput = 0, writtenInput = 0) {
  const cached = nonNegative(cachedInput) ? Math.min(cachedInput, input) : 0
  const written = nonNegative(writtenInput) ? Math.min(writtenInput, input - cached) : 0
  const { inputMicrosPerMillion: rate, outputMicrosPerMillion } = price
  const count = BigInt(input - cached - written) * BigInt(rate) +
    BigInt(cached) * BigInt(price.cachedInputMicrosPerMillion ?? rate) +
    BigInt(written) * BigInt(price.cacheWriteInputMicrosPerMillion ?? rate) +
    BigInt(output) * BigInt(outputMicrosPerMillion)
  const amount = Number((count + unit - 1n) / unit)
  if (!Number.isSafeInteger(amount)) throw new RangeError('Price overflow')
  return amount
}

/**
 * What the prompt cache did for a run: the share of input tokens it served, and the
 * dollars saved against paying the plain input rate for all of them. Writes cost
 * extra, so the saving can be negative. Either is null when it cannot be known.
 */
export function cacheReport(usage, pricing) {
  const { inputTokens = 0, cachedInputTokens: cached, cacheCreationInputTokens: written = 0 } = usage ?? {}
  if (cached === undefined) return { cacheHitRate: null, cacheSavingsUSD: null }
  const cacheHitRate = inputTokens ? Number((cached / inputTokens).toFixed(4)) : 0
  const { inputMicrosPerMillion: rate, cachedInputMicrosPerMillion, cacheWriteInputMicrosPerMillion } = pricing ?? {}
  if (cachedInputMicrosPerMillion === undefined) return { cacheHitRate, cacheSavingsUSD: null }
  const saved = cached * (rate - cachedInputMicrosPerMillion) - written * ((cacheWriteInputMicrosPerMillion ?? rate) - rate)
  return { cacheHitRate, cacheSavingsUSD: Number((saved / 1e12).toFixed(6)) }
}

export function priceCard(pricing, maxOutputTokens) {
  if (pricing === undefined) return null
  const {
    inputMicrosPerMillion,
    outputMicrosPerMillion,
    cachedInputMicrosPerMillion,
    cacheWriteInputMicrosPerMillion,
    maxInputTokens,
    inferenceMicrosUSD
  } = pricing
  if (![inputMicrosPerMillion, outputMicrosPerMillion, maxInputTokens, inferenceMicrosUSD].every(positive) ||
      maxInputTokens > 10000000 || Math.max(inputMicrosPerMillion, outputMicrosPerMillion) > 10000000000) {
    throw new TypeError('Invalid inference price card')
  }
  for (const rate of [cachedInputMicrosPerMillion, cacheWriteInputMicrosPerMillion]) {
    if (rate !== undefined && (!nonNegative(rate) || rate > 10000000000)) {
      throw new TypeError('Invalid inference price card')
    }
  }
  const card = {
    inputMicrosPerMillion,
    outputMicrosPerMillion,
    cachedInputMicrosPerMillion: cachedInputMicrosPerMillion ?? inputMicrosPerMillion,
    ...(cacheWriteInputMicrosPerMillion !== undefined && { cacheWriteInputMicrosPerMillion }),
    maxInputTokens,
    inferenceMicrosUSD
  }
  card.reservation = reservation(card, maxInputTokens, maxOutputTokens)
  return card
}

/** What a run and the runs it delegated to have cost so far. */
const spent = run => run.usage.inferenceMicrosUSD + (run.usage.delegatedMicrosUSD ?? 0)

/**
 * Money that tools running side by side may spend. take() sets an amount aside at
 * once, so together they cannot pass the limit. Without pricing there is no limit.
 * The run keeps enough for one more model call of its own. `shares` is how many tools
 * may ask, and one that names no amount gets an equal part.
 */
export function createPurse(run, route, shares = 1) {
  const { pricing } = route
  let left = pricing ? Math.max(0, pricing.inferenceMicrosUSD - spent(run) - pricing.reservation) : Infinity
  let waiting = shares
  let total = 0
  return {
    get spent() { return total },
    take(wanted = Math.floor(left / Math.max(1, waiting))) {
      waiting--
      const granted = Math.min(wanted, left)
      left -= granted
      return granted
    },
    settle(granted, used) {
      left += granted === Infinity ? 0 : Math.max(0, granted - used)
      total += used
    }
  }
}

// Every input token of a request may turn out to be a cache write.
const reservation = (price, input, output) => Math.max(estimate(price, input, output), estimate(price, input, output, 0, input))

export function reserve(run, route, estimatedInputTokens) {
  if (!route.pricing) return true
  const useEstimate = positive(estimatedInputTokens) &&
    estimatedInputTokens <= route.pricing.maxInputTokens &&
    positive(route.spec?.model?.maxOutputTokens)
  const reserved = useEstimate
    ? reservation(route.pricing, estimatedInputTokens, route.spec.model.maxOutputTokens)
    : route.pricing.reservation
  if (spent(run) + reserved > route.pricing.inferenceMicrosUSD) return false
  run.usage.reservedMicrosUSD = reserved
  return true
}

export function record(run, usage, route) {
  run.usage.inputTokens += usage.inputTokens
  run.usage.outputTokens += usage.outputTokens
  const hasCached = nonNegative(usage.cachedInputTokens)
  if (hasCached) {
    run.usage.cachedInputTokens = (run.usage.cachedInputTokens ?? 0) + usage.cachedInputTokens
  }
  const written = nonNegative(usage.cacheCreationInputTokens) ? usage.cacheCreationInputTokens : 0
  if (usage.cacheCreationInputTokens !== undefined) {
    run.usage.cacheCreationInputTokens = (run.usage.cacheCreationInputTokens ?? 0) + written
  }
  if (!route.pricing) return true
  const cached = hasCached ? usage.cachedInputTokens : 0
  const amount = estimate(route.pricing, usage.inputTokens, usage.outputTokens, cached, written)
  run.usage.inferenceMicrosUSD += amount
  run.usage.reservedMicrosUSD = 0
  return usage.inputTokens <= route.pricing.maxInputTokens &&
    usage.outputTokens <= route.spec.model.maxOutputTokens &&
    spent(run) <= route.pricing.inferenceMicrosUSD
}
