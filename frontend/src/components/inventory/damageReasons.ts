// One shared damage-reason picklist for every damaged-stock / replacement form.
// Labels come from `inventory.damage_reasons.<value>` in both languages.
export const DAMAGE_REASON_VALUES = [
  "customer_return",
  "transit_damage",
  "handling",
  "activation_failure",
  "other",
] as const;

export type DamageReasonValue = (typeof DAMAGE_REASON_VALUES)[number];

export function damageReasonKey(value: string): string {
  return `inventory.damage_reasons.${value}`;
}
