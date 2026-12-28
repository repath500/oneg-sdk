// Prices are integer millionths of a US dollar per million tokens. Round once
// per model request. This is a local estimate, not the vendor's final invoice.
const unit = 1000000n
const positive = value => Number.isSafeInteger(value) && value > 0
const nonNegative = value => Number.isSafeInteger(value) && value >= 0

export function estimate(price, input, output, cachedInput = 0) {
  const cached = nonNegative(cachedInput) ? Math.min(cachedInput, input) : 0
  const uncached = input - cached
  const cachedRate = price.cachedInputMicrosPerMillion ?? price.inputMicrosPerMillion
  const count = BigInt(uncached) * BigInt(price.inputMicrosPerMillion) +
    BigInt(cached) * BigInt(cachedRate) +
    BigInt(output) * BigInt(price.outputMicrosPerMillion)
  const amount = Number((count + unit - 1n) / unit)
  if (!Number.isSafeInteger(amount)) throw new RangeError('Price overflow')
  return amount
}

export function priceCard(pricing, maxOutputTokens) {
  if (pricing === undefined) return null
  const {
    inputMicrosPerMillion,
    outputMicrosPerMillion,
    cachedInputMicrosPerMillion,
    maxInputTokens,
    inferenceMicrosUSD
  } = pricing
  if (![inputMicrosPerMillion, outputMicrosPerMillion, maxInputTokens, inferenceMicrosUSD].every(positive) ||
      maxInputTokens > 10000000 || Math.max(inputMicrosPerMillion, outputMicrosPerMillion) > 10000000000) {
    throw new TypeError('Invalid inference price card')
  }
  if (cachedInputMicrosPerMillion !== undefined &&
      (!nonNegative(cachedInputMicrosPerMillion) || cachedInputMicrosPerMillion > 10000000000)) {
    throw new TypeError('Invalid inference price card')
  }
  const card = {
    inputMicrosPerMillion,
    outputMicrosPerMillion,
    cachedInputMicrosPerMillion: cachedInputMicrosPerMillion ?? inputMicrosPerMillion,
    maxInputTokens,
    inferenceMicrosUSD
  }
  card.reservation = estimate(card, maxInputTokens, maxOutputTokens)
  return card
}

export function reserve(run, route, estimatedInputTokens) {
  if (!route.pricing) return true
  const useEstimate = positive(estimatedInputTokens) &&
    estimatedInputTokens <= route.pricing.maxInputTokens &&
    positive(route.spec?.model?.maxOutputTokens)
  const reserved = useEstimate
    ? estimate(route.pricing, estimatedInputTokens, route.spec.model.maxOutputTokens)
    : route.pricing.reservation
  if (run.usage.inferenceMicrosUSD + reserved > route.pricing.inferenceMicrosUSD) return false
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
  if (!route.pricing) return true
  const cached = hasCached ? usage.cachedInputTokens : 0
  const amount = estimate(route.pricing, usage.inputTokens, usage.outputTokens, cached)
  run.usage.inferenceMicrosUSD += amount
  run.usage.reservedMicrosUSD = 0
  return usage.inputTokens <= route.pricing.maxInputTokens &&
    usage.outputTokens <= route.spec.model.maxOutputTokens &&
    run.usage.inferenceMicrosUSD <= route.pricing.inferenceMicrosUSD
}
