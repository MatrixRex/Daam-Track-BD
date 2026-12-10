/**
 * The catalog groups price series into products -> size variants -> one series per store.
 * A selected item is one variant; its `name` is the key used by charts, colors and stats.
 */

const STALE_SERIES_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const fetchJson = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
};

/** Wraps the flat meta.json (data without a catalog) as one product per entry. */
export const metaToCatalog = (meta) => ({
    sources: {},
    products: meta.map(entry => ({
        id: entry.name,
        name: entry.name,
        category: entry.category,
        image: entry.image,
        variants: [{
            id: entry.name,
            name: entry.name,
            label: entry.unit,
            unit: entry.unit,
            price: entry.price,
            default: true,
            series: [{ name: entry.name, source: 'chaldal' }]
        }]
    }))
});

/** Restores the values scraper/catalog.py (compact) leaves out of catalog.json. */
export const expandCatalog = ({ products, sources, latestDate }) => ({
    sources,
    products: products.map(product => {
        const variants = product.variants.map(v => {
            const name = v.name ?? product.name;
            const series = v.series.map(([source, price, seriesName, lastDate]) => ({
                source,
                price,
                name: seriesName || name,
                lastDate: lastDate || latestDate
            }));
            return {
                id: name,
                name,
                unit: v.unit,
                label: v.label ?? v.unit,
                price: v.price ?? series[0].price,
                default: Boolean(v.default),
                series
            };
        });
        if (!variants.some(v => v.default)) variants[0].default = true;
        return { id: variants[0].name, name: product.name, category: product.category, image: product.image, variants };
    })
});

/** Flags series whose store is stale or that have stopped receiving prices. */
const markStaleSeries = ({ products, sources = {} }) => {
    let newest = '';
    products.forEach(p => p.variants.forEach(v => v.series.forEach(s => {
        if (s.lastDate > newest) newest = s.lastDate;
    })));
    products.forEach(p => p.variants.forEach(v => v.series.forEach(s => {
        const behind = s.lastDate ? (Date.parse(newest) - Date.parse(s.lastDate)) / DAY_MS : 0;
        s.stale = Boolean(sources[s.source]?.staleSince) || behind > STALE_SERIES_DAYS;
    })));
    return { products, sources };
};

export const loadCatalog = async (baseUrl) => {
    try {
        return markStaleSeries(expandCatalog(await fetchJson(`${baseUrl}/data/catalog.json`)));
    } catch (err) {
        console.warn('catalog.json unavailable, falling back to meta.json:', err);
        return metaToCatalog(await fetchJson(`${baseUrl}/data/meta.json`));
    }
};

export const variantToItem = (product, variant) => ({
    name: variant.name,
    unit: variant.unit,
    price: variant.price,
    label: variant.label,
    series: variant.series,
    variantId: variant.id,
    productId: product.id,
    productName: product.name,
    category: product.category,
    image: product.image,
    variants: product.variants
});

/** The item shown in search results for a product: its default variant. */
export const productToItem = (product) => ({
    ...variantToItem(product, product.variants.find(v => v.default) || product.variants[0]),
    variantCount: product.variants.length,
    variantLabels: product.variants.map(v => v.label),
    storeNames: [...new Set(product.variants.flatMap(v => v.series.map(s => s.source)))]
});

/**
 * Merges the rows of a variant's series into one price per date: the cheapest store,
 * ignoring stores that are stale on that date whenever a current one has a price.
 * @param rows    [{ date, series, price }]
 * @param series  [{ name, source }] in priority order (only breaks price ties)
 * @param sources { [source]: { staleSince } }
 */
export const mergeSeriesRows = (rows, series, sources = {}) => {
    const order = new Map(series.map((s, i) => [s.name, i]));
    const sourceOf = new Map(series.map(s => [s.name, s.source]));
    const byDate = new Map();
    rows.forEach(row => {
        if (!byDate.has(row.date)) byDate.set(row.date, []);
        byDate.get(row.date).push({
            price: Number(row.price),
            source: sourceOf.get(row.series),
            rank: order.get(row.series) ?? series.length
        });
    });

    return [...byDate.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([date, candidates]) => {
            const current = candidates.filter(c => {
                const staleSince = sources[c.source]?.staleSince;
                return !staleSince || staleSince > date;
            });
            const pool = current.length ? current : candidates;
            const best = pool.reduce((a, b) => (
                b.price < a.price || (b.price === a.price && b.rank < a.rank) ? b : a
            ));
            const bySource = {};
            candidates.forEach(c => { bySource[c.source] = c.price; });
            return { date, price: best.price, source: best.source, bySource };
        });
};

export const STORE_LABELS = { chaldal: 'Chaldal', shwapno: 'Shwapno' };
