import clsx from 'clsx';
import { getNormalizedPrice, parseUnit } from '../utils/quantityUtils';
import { useLanguage } from '../context/LanguageContext.jsx';

const PER_UNIT_LABELS = { mass: 'kg', volume: 'L', count: 'pc' };
const ONE_OF_EACH = { mass: 1, volume: 1, count: 1 };

/** Dropdown to switch between the pack sizes of a product. */
export default function SizeSelect({ item, onChange, showPrices = false, className }) {
  const { t, tUnit, formatPrice } = useLanguage();

  const optionText = (variant) => {
    if (!showPrices) return tUnit(variant.label);
    let text = `${tUnit(variant.label)} · ৳${formatPrice(variant.price)}`;
    const perUnit = PER_UNIT_LABELS[parseUnit(variant.unit).type];
    if (perUnit) {
      const price = Math.round(getNormalizedPrice(variant.price, variant.unit, ONE_OF_EACH));
      if (Number.isFinite(price)) text += ` (৳${formatPrice(price)}/${perUnit})`;
    }
    return text;
  };

  return (
    <select
      value={item.variantId}
      aria-label={t('size')}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(item.name, e.target.value)}
      className={clsx(
        "bg-background border border-border rounded-md text-foreground cursor-pointer focus:outline-none focus:ring-2 focus:ring-ring/30",
        className
      )}
    >
      {item.variants.map(variant => (
        <option key={variant.id} value={variant.id}>{optionText(variant)}</option>
      ))}
    </select>
  );
}
