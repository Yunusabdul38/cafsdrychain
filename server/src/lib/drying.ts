/**
 * Sanity checks on recorded drying weights.
 *
 * Drying removes water and nothing else, so a batch can never weigh less than
 * the solid matter it started with. That floor is a property of the crop, not
 * of the dryer or the weather, which makes it a safe thing to enforce: anything
 * below it was mistyped or mismeasured.
 *
 * It exists because seven real batches were recorded losing 90% or more of
 * their mass, including maize going from 1.1 kg to 0.1 kg. Maize is roughly a
 * fifth water, so that cannot happen. Nothing in the system objected, the
 * records were written, and the error only surfaced because the chain rejected
 * the rounded weight for an unrelated reason.
 */

/**
 * Dry-matter fraction: the share of fresh weight that is not water.
 *
 * These are for produce AS IT ARRIVES, not as it is sold. The published
 * figures for grains and nuts usually describe the dried commodity, and using
 * those here set the floor above what a real batch weighs: freshly lifted
 * groundnut is a third water, so 100 kg drying to 60 kg is correct and was
 * being flagged as impossible.
 *
 * Taken as the low end of the usual range for each crop, so the check errs
 * towards accepting. Products not listed are not checked rather than guessed.
 */
const DRY_MATTER: Record<string, number> = {
  // Grains and legumes, at harvest rather than at sale.
  maize: 0.7,
  corn: 0.7,
  rice: 0.75,
  paddy: 0.75,
  sorghum: 0.8,
  millet: 0.8,
  wheat: 0.8,
  cowpea: 0.8,
  beans: 0.8,
  // In shell and freshly lifted, which is a third to a half water.
  groundnut: 0.5,
  peanut: 0.5,
  soybean: 0.8,
  sesame: 0.8,

  // Roots and tubers.
  yam: 0.3,
  cassava: 0.35,
  potato: 0.2,
  // Listed before the substring match would catch it on "potato", which is
  // wetter and would set the floor too low.
  'sweet potato': 0.28,
  cocoyam: 0.3,
  ginger: 0.2,
  turmeric: 0.2,

  // Fruit and vegetables — mostly water, so they lose the most.
  plantain: 0.35,
  banana: 0.25,
  mango: 0.18,
  pepper: 0.2,
  chilli: 0.2,
  chili: 0.2,
  tomato: 0.06,
  onion: 0.11,
  okra: 0.1,
  okro: 0.1,
  spinach: 0.08,
  ugu: 0.08,
  moringa: 0.2,
  hibiscus: 0.12,
  zobo: 0.12,

  // Animal products.
  fish: 0.25,
  meat: 0.3,
  beef: 0.3,
};

/**
 * Allowance for variety, growing conditions and scale accuracy. Without it a
 * high-moisture variety at the edge of its range would be refused.
 */
const TOLERANCE = 0.8;

/** The crop's dry-matter fraction, or null when the product is unknown to us. */
function dryMatterFraction(product: string): number | null {
  const name = product.trim().toLowerCase();
  if (DRY_MATTER[name] !== undefined) return DRY_MATTER[name];
  // "White Yam", "dried okra", "Yam (puna)" should all match their crop. The
  // longest match wins, so "Sweet Potato Chips" resolves to sweet potato
  // rather than to potato, whichever order the table happens to list them in.
  let best = null;
  for (const [crop, fraction] of Object.entries(DRY_MATTER)) {
    if (name.includes(crop) && (best === null || crop.length > best.crop.length)) {
      best = { crop, fraction };
    }
  }
  return best?.fraction ?? null;
}

/**
 * The lowest dried weight that is physically possible for this crop, or null
 * when the product is unknown.
 */
function minimumDriedWeight(product: string, freshWeight: number): number | null {
  const fraction = dryMatterFraction(product);
  if (fraction === null) return null;
  return freshWeight * fraction * TOLERANCE;
}

/**
 * Why a dried weight is impossible, or null when it is acceptable.
 * The message is shown to the operator, so it says what to do about it.
 */
export function impossibleDriedWeight(
  product: string,
  freshWeight: number,
  finalWeight: number
): string | null {
  const floor = minimumDriedWeight(product, freshWeight);
  if (floor === null || finalWeight >= floor) return null;

  const lost = Math.round((1 - finalWeight / freshWeight) * 100);
  return (
    `${finalWeight} kg is too light for ${freshWeight} kg of ${product.toLowerCase()}. ` +
    `That is ${lost}% of the weight gone, and only water can be lost. ` +
    `Expect at least ${floor.toFixed(2)} kg. Check the scale reading and the decimal point.`
  );
}
