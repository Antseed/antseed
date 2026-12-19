import type { ServiceApiProtocol } from './service-api.js';

export const UNIT_BILLING_UNITS_V1 = [
  'output_images',
  'completed_requests',
  'video_generations',
  'video_seconds',
  /** Characters of text a speech service read aloud (`input` of `POST /v1/audio/speech`). */
  'input_characters',
] as const;

/**
 * Request attributes a billing component can match. Wire ids follow this
 * order, so new keys are appended. `aspect_ratio` and `audio` (`"true"` or
 * `"false"`) price a video create by the options the upstream bills by; only
 * metadata v16+ documents may name them. `reference_video` (`"true"` or
 * `"false"`) is whether the create sends reference videos, which upstreams
 * bill on top of the output; only metadata v17+ documents may name it.
 * `input_images` is how many image files an image edit sends (`"1"`, `"2"`,
 * ...), which upstreams bill as input on top of the output; only metadata v18+
 * documents may name it.
 */
export const UNIT_BILLING_MATCH_KEYS_V1 = [
  'model',
  'size',
  'quality',
  'resolution',
  'aspect_ratio',
  'audio',
  'reference_video',
  'input_images',
] as const;

export type UnitBillingUnitV1 = (typeof UNIT_BILLING_UNITS_V1)[number];
export type UnitBillingMatchKeyV1 = (typeof UNIT_BILLING_MATCH_KEYS_V1)[number];

export interface UnitBillingComponentV1 {
  unit: UnitBillingUnitV1;
  priceUsd: number;
  match?: Partial<Record<UnitBillingMatchKeyV1, string>>;
}

export interface UnitBillingModelV1 {
  version: 1;
  components: UnitBillingComponentV1[];
}

export type ServiceUnitBillingModelsV1 = Record<
  string,
  Partial<Record<ServiceApiProtocol, UnitBillingModelV1>>
>;

export interface UnitBillingUsage {
  units: Partial<Record<UnitBillingUnitV1, number>>;
}

export interface UnitBillingUsageReportV1 {
  version: 1;
  units: Partial<Record<UnitBillingUnitV1, string>>;
}

export interface UnitBillingContext {
  sellerPeerId: string;
  provider: string;
  service: string;
  serviceApiProtocol: ServiceApiProtocol;
  attributes?: Partial<Record<UnitBillingMatchKeyV1, string>>;
  unitLimits?: Partial<Record<UnitBillingUnitV1, number>>;
}

export const GENERATED_IMAGE_OUTPUT_UNIT_V1 = 'output_images' satisfies UnitBillingUnitV1;

export const FREE_UNIT_BILLING_MODEL_V1: UnitBillingModelV1 = {
  version: 1,
  components: [],
};

export const UNIT_BILLING_UNIT_SET_V1 = new Set<string>(UNIT_BILLING_UNITS_V1);
export const UNIT_BILLING_MATCH_KEY_SET_V1 = new Set<string>(UNIT_BILLING_MATCH_KEYS_V1);

export function isUnitBillingUnitV1(value: string): value is UnitBillingUnitV1 {
  return UNIT_BILLING_UNIT_SET_V1.has(value);
}

export function isUnitBillingMatchKeyV1(value: string): value is UnitBillingMatchKeyV1 {
  return UNIT_BILLING_MATCH_KEY_SET_V1.has(value);
}

export function isValidUnitBillingComponentV1(component: UnitBillingComponentV1): boolean {
  return isUnitBillingUnitV1(component.unit);
}

export function unitUsageToBillingReport(usage: UnitBillingUsage): UnitBillingUsageReportV1 {
  const units: Partial<Record<UnitBillingUnitV1, string>> = {};
  for (const [unit, count] of Object.entries(usage.units)) {
    if (!isUnitBillingUnitV1(unit) || count === undefined) continue;
    units[unit] = String(count);
  }
  return {
    version: 1,
    units,
  };
}

export function validateUnitBillingModelV1(model: UnitBillingModelV1): string[] {
  const errors: string[] = [];
  if (!model || typeof model !== 'object' || model.version !== 1 || !Array.isArray(model.components)) {
    return ['Unit billing model must be version 1 with a components array'];
  }
  model.components.forEach((component, index) => {
    if (!component || typeof component !== 'object') {
      errors.push(`components[${index}] must be an object`);
      return;
    }
    if (!isUnitBillingUnitV1(component.unit)) {
      errors.push(`components[${index}].unit is unsupported`);
    }
    if (!isValidUnitBillingComponentV1(component)) {
      errors.push(`components[${index}] must use a supported unit`);
    }
    if (!Number.isFinite(component.priceUsd) || component.priceUsd < 0) {
      errors.push(`components[${index}].priceUsd must be a non-negative finite number`);
    }
    if (component.match !== undefined) {
      if (!component.match || typeof component.match !== 'object' || Array.isArray(component.match)) {
        errors.push(`components[${index}].match must be an object`);
      } else {
        for (const [key, value] of Object.entries(component.match)) {
          if (!isUnitBillingMatchKeyV1(key)) {
            errors.push(`components[${index}].match.${key} is unsupported`);
          }
          if (typeof value !== 'string' || value.length === 0) {
            errors.push(`components[${index}].match.${key} must be a non-empty string`);
          }
        }
      }
    }
  });
  return errors;
}

export function isFreeUnitBillingModel(model: UnitBillingModelV1): boolean {
  return model.components.length === 0
    || model.components.every((component) => Number.isFinite(component.priceUsd) && component.priceUsd <= 0);
}

/** The buyer's price of some unit usage. */
export interface EvaluatedUnitBilling {
  /** The price in USDC base units. */
  costUsdc: bigint;
  /** Whether the usage meets a positive price, even if `costUsdc` rounds to `0n`. */
  priced: boolean;
}

interface EvaluatedUnitBillingInternal extends EvaluatedUnitBilling {
  /** True when at least one positive unit count matched an explicit component in `model.components`. */
  matchedExplicitComponent: boolean;
}

function evaluateUnitBillingInternal(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  usage: UnitBillingUsage,
): EvaluatedUnitBillingInternal {
  const validationErrors = validateUnitBillingModelV1(model);
  if (validationErrors.length > 0) {
    throw new Error(`Invalid unit billing model: ${validationErrors.join('; ')}`);
  }

  let totalUsd = 0;
  let priced = false;
  const matchedUnits = new Set<UnitBillingUnitV1>();
  for (const component of model.components) {
    const unitCount = normalizedUnitCount(usage, component.unit);
    if (unitCount <= 0) continue;
    if (!componentMatchesContext(component, context)) continue;

    matchedUnits.add(component.unit);
    totalUsd += unitCount * component.priceUsd;
    // validateUnitBillingModelV1 guarantees a finite, non-negative price.
    priced ||= component.priceUsd > 0;
  }

  if (model.components.length > 0) {
    for (const unit of UNIT_BILLING_UNITS_V1) {
      if (normalizedUnitCount(usage, unit) > 0 && !matchedUnits.has(unit)) {
        throw new Error(`No billing component matched ${unit} for the request context`);
      }
    }
  }

  return { costUsdc: usdToMicroUsdc(totalUsd), priced, matchedExplicitComponent: matchedUnits.size > 0 };
}

/**
 * Price unit usage against a model, and say whether it met a positive price.
 * Throws when the model is invalid or a used unit matches no component.
 */
export function evaluateUnitBillingDetails(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  usage: UnitBillingUsage,
): EvaluatedUnitBilling {
  const { costUsdc, priced } = evaluateUnitBillingInternal(model, context, usage);
  return { costUsdc, priced };
}

export function evaluateUnitBilling(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  usage: UnitBillingUsage,
): bigint {
  return evaluateUnitBillingDetails(model, context, usage).costUsdc;
}

export function validateUnitBillingUsageReportV1(report: UnitBillingUsageReportV1): string[] {
  const errors: string[] = [];
  if (!report || typeof report !== 'object' || report.version !== 1) {
    return ['Unit billing usage report must be version 1'];
  }
  if (!report.units || typeof report.units !== 'object' || Array.isArray(report.units)) {
    errors.push('units must be an object');
  } else {
    for (const [unit, value] of Object.entries(report.units)) {
      if (!isUnitBillingUnitV1(unit)) errors.push(`Unsupported billing unit "${unit}"`);
      if (typeof value !== 'string') {
        errors.push(`Unit "${unit}" must be encoded as a string`);
      } else {
        try {
          parseUnitCount(value, unit);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : `Unit "${unit}" must be a safe non-negative integer decimal string`);
        }
      }
    }
  }
  return errors;
}

export function unitUsageFromReport(report: UnitBillingUsageReportV1): UnitBillingUsage {
  const units: Partial<Record<UnitBillingUnitV1, number>> = {};
  for (const [unit, value] of Object.entries(report.units)) {
    if (!isUnitBillingUnitV1(unit)) continue;
    units[unit] = parseUnitCount(value, unit);
  }
  return { units };
}

/** A 32-bit float's significand keeps 23 bits: its rounding gap is at most one part in 2^23. */
const FLOAT32_ULP_DENOM = 1n << 23n;
const FLOAT64_VIEW = new DataView(new ArrayBuffer(8));
const FLOAT64_EXP_BIAS = 1023;
const FLOAT64_FRAC_BITS = 52;
const FLOAT64_MANTISSA_MASK = (1n << 52n) - 1n;
const FLOAT64_IMPLICIT_BIT = 1n << 52n;
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Scale a positive bigint `buyerCost` by a finite positive IEEE-754 double
 * `multiplier` using exact rational decomposition (`numerator * 2^shift`) and
 * bigint ceiling division, with zero float conversion of `buyerCost`.
 * Returns `null` when the product would overflow `uint256`.
 */
function scaleCostCeil(buyerCost: bigint, multiplier: number): bigint | null {
  if (multiplier === 1) return buyerCost <= MAX_UINT256 ? buyerCost : null;
  FLOAT64_VIEW.setFloat64(0, multiplier, false);
  const bits = FLOAT64_VIEW.getBigUint64(0, false);
  const biasedExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & FLOAT64_MANTISSA_MASK;
  const numerator = biasedExp === 0 ? frac : (FLOAT64_IMPLICIT_BIT | frac);
  const shift = (biasedExp === 0 ? 1 : biasedExp) - FLOAT64_EXP_BIAS - FLOAT64_FRAC_BITS;
  if (shift >= 0) {
    // Reject huge positive exponents before shifting so absurd multipliers like
    // Number.MAX_VALUE fail closed immediately without allocating huge bigints.
    if (shift > 256) return null;
    const scaled = (buyerCost * numerator) << BigInt(shift);
    return scaled <= MAX_UINT256 ? scaled : null;
  }
  const denomShift = BigInt(-shift);
  const scaled = (buyerCost * numerator + (1n << denomShift) - 1n) >> denomShift;
  return scaled <= MAX_UINT256 ? scaled : null;
}

export interface MaxAcceptableClaimOptions {
  /**
   * The work met a positive rate on the buyer's own inputs, even if its
   * `buyerCost` rounds to `0n`. Such a cost keeps one base unit of rounding.
   */
  pricedBeforeRounding?: boolean;
}

/**
 * The most a seller may claim for work the buyer prices at `buyerCost` itself:
 * that cost times `multiplier`, plus room for rounding. Announced prices travel
 * as 32-bit floats and reach the buyer as the shortest decimal that maps back
 * to the float, while a seller prices with the values it configured. The two
 * prices can differ by up to one part in 2^23, so a positive cost allows
 * `1 + ceil(buyerCost / 2^23)` base units above it. Nothing is acceptable for
 * work the buyer prices at zero, unless `pricedBeforeRounding` says it met a
 * positive rate: then the seller may still round it to one base unit. A
 * negative cost, or a multiplier that is zero, negative, not finite, or
 * overflows `uint256`, accepts nothing.
 */
export function maxAcceptableClaim(
  buyerCost: bigint,
  multiplier: number,
  options?: MaxAcceptableClaimOptions,
): bigint {
  if (buyerCost < 0n || !Number.isFinite(multiplier) || multiplier <= 0) return 0n;
  if (buyerCost === 0n) return options?.pricedBeforeRounding === true ? 1n : 0n;
  const scaled = scaleCostCeil(buyerCost, multiplier);
  if (scaled === null) return 0n;
  const allowance = 1n + (buyerCost + FLOAT32_ULP_DENOM - 1n) / FLOAT32_ULP_DENOM;
  const total = scaled + allowance;
  return total <= MAX_UINT256 ? total : 0n;
}

/** What the buyer made of a seller's unit usage report that passed validation. */
export interface ValidatedUnitBillingUsage extends EvaluatedUnitBilling {
  /** The reported usage, parsed. */
  usage: UnitBillingUsage;
}

/**
 * Result of verifying a seller's unit usage evidence against the request limits,
 * observed delivery, and the buyer's billing model without throwing solely on a
 * price mismatch above `maxAcceptable`.
 */
export interface VerifiedUnitBillingUsage extends ValidatedUnitBillingUsage {
  /** Maximum acceptable unit cost at the buyer's model and tolerance (`maxAcceptableClaim`). */
  maxAcceptable: bigint;
  /** True when valid observed usage (including an explicitly zero-priced component) claimed more than `maxAcceptable`. */
  priceExceeded: boolean;
}

/**
 * Check a seller's unit usage evidence against the request limits, observed
 * delivery, and the buyer's own price for that usage, separating invalid usage
 * evidence from a price mismatch on valid usage. Throws when `sellerCost` is
 * negative, the report or model is invalid, usage exceeds request limits or
 * observed delivery, positive cost claims zero reported units or an empty
 * model, or the tolerance is invalid or overflows (`maxAcceptable <= 0n` on a
 * positively-priced claim). Returns `priceExceeded: true` with `maxAcceptable`
 * (including `0n` for valid observed units matching an explicit zero rate) when
 * the usage evidence is valid but `sellerCost > maxAcceptable`.
 */
export function verifyUnitBillingUsage(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  report: UnitBillingUsageReportV1,
  sellerCost: bigint,
  costToleranceMultiplier: number,
  observedUsage?: UnitBillingUsage,
): VerifiedUnitBillingUsage {
  if (sellerCost < 0n) {
    throw new Error(`Seller unit billing cost ${sellerCost} must not be negative`);
  }
  const errors = validateUnitBillingUsageReportV1(report);
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }

  const usage = unitUsageFromReport(report);
  validateUsageWithinRequestLimits(usage, context);
  if (observedUsage) {
    validateUsageWithinObservedUsage(usage, observedUsage);
  } else if (sellerCost > 0n) {
    throw new Error('Positive unit billing cost claimed before the buyer observed the delivered response');
  }
  const { costUsdc: buyerEstimate, priced: unitPriced, matchedExplicitComponent } = evaluateUnitBillingInternal(
    model,
    context,
    usage,
  );
  if (sellerCost > 0n && (!Number.isFinite(costToleranceMultiplier) || costToleranceMultiplier <= 0)) {
    throw new Error(`Seller unit billing cost ${sellerCost} exceeds buyer estimate ${buyerEstimate}`);
  }
  if (sellerCost > 0n && buyerEstimate <= 0n && !unitPriced && !matchedExplicitComponent) {
    throw new Error('Positive unit billing cost recomputed to zero');
  }

  const maxAcceptable = maxAcceptableClaim(buyerEstimate, costToleranceMultiplier, { pricedBeforeRounding: unitPriced });
  if (sellerCost > 0n && (buyerEstimate > 0n || unitPriced) && maxAcceptable <= 0n) {
    throw new Error(`Seller unit billing cost ${sellerCost} exceeds buyer estimate ${buyerEstimate}`);
  }
  return {
    costUsdc: buyerEstimate,
    priced: unitPriced,
    usage,
    maxAcceptable,
    priceExceeded: sellerCost > maxAcceptable,
  };
}

/**
 * Check a seller's unit usage report and claimed cost against the request
 * and the buyer's own price for that usage. Throws when the report is invalid,
 * exceeds the request's limits or what the buyer observed, or claims more than
 * the buyer's price plus rounding.
 */
export function validateUnitBillingUsageDetails(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  report: UnitBillingUsageReportV1,
  sellerCost: bigint,
  costToleranceMultiplier: number,
  observedUsage?: UnitBillingUsage,
): ValidatedUnitBillingUsage {
  const verified = verifyUnitBillingUsage(
    model,
    context,
    report,
    sellerCost,
    costToleranceMultiplier,
    observedUsage,
  );
  if (verified.priceExceeded) {
    if (verified.costUsdc <= 0n && !verified.priced) {
      throw new Error('Positive unit billing cost recomputed to zero');
    }
    throw new Error(`Seller unit billing cost ${sellerCost} exceeds buyer estimate ${verified.costUsdc}`);
  }
  return { costUsdc: verified.costUsdc, priced: verified.priced, usage: verified.usage };
}

/** `validateUnitBillingUsageDetails`, returning only the buyer's price of the usage. */
export function validateUnitBillingUsage(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  report: UnitBillingUsageReportV1,
  sellerCost: bigint,
  costToleranceMultiplier: number,
  observedUsage?: UnitBillingUsage,
): bigint {
  return validateUnitBillingUsageDetails(
    model,
    context,
    report,
    sellerCost,
    costToleranceMultiplier,
    observedUsage,
  ).costUsdc;
}

export function usdToMicroUsdc(value: number): bigint {
  return BigInt(Math.max(0, Math.round(value * 1_000_000)));
}

function parseUnitCount(value: string, unit: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new Error(`Unit "${unit}" must be a canonical non-negative integer decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Unit "${unit}" exceeds the maximum safe integer`);
  }
  return Number(parsed);
}

function normalizedUnitCount(usage: UnitBillingUsage, unit: UnitBillingUnitV1): number {
  const value = usage.units[unit] ?? 0;
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

/** Whether a component applies to a request with these attributes: every `match` entry must equal one. */
export function componentMatchesAttributes(
  component: Pick<UnitBillingComponentV1, 'match'>,
  attributes: UnitBillingContext['attributes'] = {},
): boolean {
  return (Object.entries(component.match ?? {}) as Array<[UnitBillingMatchKeyV1, string]>)
    .every(([key, expected]) => attributes[key] === expected);
}

function componentMatchesContext(component: UnitBillingComponentV1, context: UnitBillingContext): boolean {
  return componentMatchesAttributes(component, context.attributes);
}

function validateUsageWithinRequestLimits(usage: UnitBillingUsage, context: UnitBillingContext): void {
  for (const unit of UNIT_BILLING_UNITS_V1) {
    const limit = context.unitLimits?.[unit];
    const count = usage.units[unit];
    if (limit !== undefined && count !== undefined && count > limit) {
      throw new Error(`Seller reported ${unit}=${count} but request allowed ${limit}`);
    }
  }
}

function validateUsageWithinObservedUsage(usage: UnitBillingUsage, observed: UnitBillingUsage): void {
  for (const [unit, claimed] of Object.entries(usage.units)) {
    if (!isUnitBillingUnitV1(unit) || claimed === undefined || claimed <= 0) continue;
    const observedCount = observed.units[unit] ?? 0;
    if (claimed > observedCount) {
      throw new Error(`Seller reported ${unit}=${claimed} but response delivered ${observedCount}`);
    }
  }
}
