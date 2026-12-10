import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import ReactECharts from 'echarts-for-react';
import * as echarts from 'echarts';
import { useDuckDB } from '../hooks/useDuckDB';
import { Loader2, AlertCircle, Calendar, ChevronDown, Settings } from 'lucide-react';
import Tooltip from './Tooltip';
import ExcelJS from 'exceljs';
import { toast } from 'sonner';
import { getNormalizedPrice, getTargetUnitLabel, parseUnit } from '../utils/quantityUtils';
import { mergeSeriesRows } from '../utils/catalog';
import { useLanguage } from '../context/LanguageContext.jsx';

// Hook to detect dark mode
const useDarkMode = () => {
    const [isDark, setIsDark] = useState(() =>
        document.documentElement.classList.contains('dark')
    );

    useEffect(() => {
        const observer = new MutationObserver(() => {
            setIsDark(document.documentElement.classList.contains('dark'));
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);

    return isDark;
};

// Helper to get date string in YYYY-MM-DD format
const formatDateForInput = (date) => {
    return date.toISOString().split('T')[0];
};

// Helper to display date in DD/MM/YYYY format
const formatDateForDisplay = (dateString) => {
    if (!dateString) return '';
    const [year, month, day] = dateString.split('-');
    return `${day}/${month}/${year}`;
};

// Get today's date in YYYY-MM-DD format
const getTodayDate = () => formatDateForInput(new Date());

// Get default date range (last 90 days)
const getDefaultDateRange = () => {
    // Up to today: a newly added product may only have today's price
    const end = new Date();
    const start = new Date('2025-11-30');
    return {
        start: formatDateForInput(start),
        end: formatDateForInput(end)
    };
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Custom styled date input component
const DateInput = ({ value, onChange, label, min, max }) => {
    const inputRef = useRef(null);
    const displayValue = formatDateForDisplay(value);

    const openPicker = () => {
        if (inputRef.current) {
            inputRef.current.showPicker?.();
        }
    };

    return (
        <div
            className="relative flex items-center bg-muted border border-border rounded-lg px-3 py-1.5 hover:border-ring hover:bg-accent transition-colors cursor-pointer"
            onClick={openPicker}
        >
            <span className="text-sm font-medium text-foreground pointer-events-none">
                {displayValue}
            </span>
            <input
                ref={inputRef}
                type="date"
                value={value}
                onChange={onChange}
                min={min}
                max={max}
                aria-label={label}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            />
        </div>
    );
};

const PriceChartECharts = React.forwardRef(({ items = [], sources, colors = [], hoveredItem, setHoveredItem, onStatsUpdate, normTargets, selectedDate, onDateSelect, onSelectedDateDataChange, onDateRangeChange }, ref) => {
    const { runQuery, loading: engineLoading } = useDuckDB();
    const { language, t, tProduct, tUnit, formatPrice, translateDate } = useLanguage();
    const echartsRef = useRef(null);
    const dataCache = useRef(new Map());
    const isDark = useDarkMode();

    const [chartData, setChartData] = useState([]);
    const [loading, setLoading] = useState(false);
    const [loadingItem, setLoadingItem] = useState(null);
    const [isNormalizing, setIsNormalizing] = useState(false);
    const [finalChartData, setFinalChartData] = useState([]);
    const localHoveredRef = useRef(null); // Ref for lag-free tooltip updates

    const finalChartDataRef = useRef(finalChartData);
    useEffect(() => {
        finalChartDataRef.current = finalChartData;
    }, [finalChartData]);

    const onDateSelectRef = useRef(onDateSelect);
    useEffect(() => {
        onDateSelectRef.current = onDateSelect;
    }, [onDateSelect]);

    const onSelectedDateDataChangeRef = useRef(onSelectedDateDataChange);
    useEffect(() => {
        onSelectedDateDataChangeRef.current = onSelectedDateDataChange;
    }, [onSelectedDateDataChange]);

    const hoveredItemRef = useRef(hoveredItem);
    useEffect(() => {
        hoveredItemRef.current = hoveredItem;
    }, [hoveredItem]);

    // Sync selected date prices with parent
    useEffect(() => {
        if (!selectedDate) {
            onSelectedDateDataChangeRef.current?.(null);
            return;
        }
        const matchedRow = finalChartData.find(row => row.date === selectedDate);
        if (matchedRow) {
            const prices = {};
            items.forEach(item => {
                const price = matchedRow[item.name] ?? matchedRow[`${item.name}_ext`];
                prices[item.name] = price;
            });
            onSelectedDateDataChangeRef.current?.({
                date: selectedDate,
                dateShort: matchedRow.dateShort,
                fullDate: matchedRow.fullDate,
                prices
            });
        } else {
            onSelectedDateDataChangeRef.current?.(null);
        }
    }, [selectedDate, finalChartData, items]);

    // Maintain color consistency
    const colorAssignmentsRef = useRef(new Map());
    const nextColorIndexRef = useRef(0);

    // Date range filter
    const defaultRange = getDefaultDateRange();
    const [startDate, setStartDate] = useState(defaultRange.start);
    const [endDate, setEndDate] = useState(defaultRange.end);
    const today = getTodayDate();

    // Sync date range back to parent
    useEffect(() => {
        onDateRangeChange?.({ start: startDate, end: endDate });
    }, [startDate, endDate, onDateRangeChange]);

    // Resolution & Aggregation State
    const [resolution, setResolution] = useState('auto'); // 'auto', 'daily', 'weekly', 'monthly', 'yearly'
    const [aggregation, setAggregation] = useState('avg'); // 'avg', 'max', 'min'
    const [isDensityOpen, setIsDensityOpen] = useState(false);
    const [isMobileDatePickerOpen, setIsMobileDatePickerOpen] = useState(false);

    // Generate filtered/extended data (Same logic)
    const filteredChartData = useMemo(() => {
        if (!startDate || !endDate || !items.length) return [];

        const startYear = parseInt(startDate.split('-')[0]);
        const endYear = parseInt(endDate.split('-')[0]);
        const multiYear = startYear !== endYear;

        // Generate all dates
        const allDates = [];
        let current = new Date(startDate);
        const end = new Date(endDate);

        while (current <= end) {
            const dateStr = formatDateForInput(current);
            const day = current.getDate();
            const monthIndex = current.getMonth();
            const year = current.getFullYear();

            allDates.push({
                date: dateStr,
                dateShort: multiYear
                    ? `${day} ${MONTH_NAMES[monthIndex]} '${String(year).slice(-2)}`
                    : `${day} ${MONTH_NAMES[monthIndex]}`,
                fullDate: `${day} ${MONTH_NAMES_FULL[monthIndex]} ${year}`
            });
            current.setDate(current.getDate() + 1);
        }

        const dataMap = new Map(chartData.map(r => [r.date, r]));

        // Calculate bounds
        const itemBounds = {};
        items.forEach(item => {
            const name = item.name;
            const itemDates = chartData
                .filter(row => row[name] !== undefined)
                .map(row => row.date)
                .sort();

            if (itemDates.length > 0) {
                itemBounds[name] = {
                    firstDate: itemDates[0],
                    lastDate: itemDates[itemDates.length - 1],
                    firstValue: chartData.find(r => r.date === itemDates[0])?.[name],
                    lastValue: chartData.find(r => r.date === itemDates[itemDates.length - 1])?.[name]
                };
            }
        });

        return allDates.map(dateEntry => {
            const existing = dataMap.get(dateEntry.date);
            const result = { ...dateEntry };

            items.forEach(item => {
                const name = item.name;
                const extKey = `${name}_ext`;
                const bounds = itemBounds[name];

                if (!bounds) {
                    result[name] = undefined;
                    result[extKey] = undefined;
                } else if (existing && existing[name] !== undefined) {
                    result[name] = existing[name];
                    result[extKey] = undefined; // No dashed line where real data exists
                } else if (dateEntry.date < bounds.firstDate) {
                    result[name] = undefined;
                    result[extKey] = bounds.firstValue;
                } else if (dateEntry.date > bounds.lastDate) {
                    result[name] = undefined;
                    result[extKey] = bounds.lastValue;
                } else {
                    result[name] = undefined;
                    result[extKey] = undefined; // ECharts handles connectNulls or we can interpolate if needed
                }
            });
            return result;
        });
    }, [chartData, startDate, endDate, items]);

    // Aggregation Logic - RELAXED
    const getEffectiveResolution = useCallback(() => {
        if (resolution !== 'auto') return resolution;
        const start = new Date(startDate);
        const end = new Date(endDate);
        const diffDays = Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24));
        if (diffDays <= 365) return 'daily'; // Up to 1 year
        if (diffDays <= 365 * 5) return 'weekly'; // Up to 5 years
        return 'monthly';
    }, [resolution, startDate, endDate]);

    const processedData = useMemo(() => {
        const effectiveRes = getEffectiveResolution();
        if (effectiveRes === 'daily' || !filteredChartData.length) return filteredChartData;

        const getGroupKey = (dateStr) => {
            const date = new Date(dateStr);
            if (effectiveRes === 'yearly') return `${date.getFullYear()}`;
            if (effectiveRes === 'monthly') return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
            if (effectiveRes === 'weekly') {
                const day = date.getDay();
                const diff = date.getDate() - day + (day === 0 ? -6 : 1);
                const monday = new Date(date.setDate(diff));
                return monday.toISOString().split('T')[0];
            }
            return dateStr;
        };

        const groups = new Map();
        filteredChartData.forEach(item => {
            const key = getGroupKey(item.date);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item);
        });

        const aggregated = [];
        const activeNames = items.map(i => i.name);

        groups.forEach((groupItems, key) => {
            const dateObj = new Date(groupItems[0].date);
            let dateShort = groupItems[0].dateShort;
            let fullDate = groupItems[0].fullDate;

            if (effectiveRes === 'monthly') {
                dateShort = dateObj.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
                fullDate = dateObj.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
            } else if (effectiveRes === 'yearly') {
                dateShort = dateObj.getFullYear().toString();
                fullDate = dateObj.getFullYear().toString();
            }

            const entry = { date: key, dateShort, fullDate };

            activeNames.forEach(name => {
                const values = groupItems.map(d => d[name]).filter(v => v !== undefined && v !== null);

                // Handle extended values
                const extValues = groupItems.map(d => d[`${name}_ext`]).filter(v => v !== undefined);
                let extVal = undefined;
                if (extValues.length > 0) extVal = extValues[0]; // Simplification for extensions

                if (values.length === 0) {
                    entry[`${name}_ext`] = extVal;
                    return;
                }

                let resultVal;
                if (aggregation === 'max') resultVal = Math.max(...values);
                else if (aggregation === 'min') resultVal = Math.min(...values);
                else resultVal = values.reduce((a, b) => a + b, 0) / values.length;

                entry[name] = Math.round(resultVal);
                // No dashed line where real data exists
            });

            aggregated.push(entry);
        });

        return aggregated;
    }, [filteredChartData, getEffectiveResolution, aggregation, items]);

    // Expose methods to parent
    React.useImperativeHandle(ref, () => ({
        exportImage: async (mode = 'download') => { // mode: 'download' | 'copy'
            if (!items.length || !finalChartData.length) {
                toast.error(t('noDataExport'));
                return;
            }

            const chart = echartsRef.current?.getEchartsInstance();
            if (!chart) return;

            // Get computed theme styles from the parent card element to match perfectly
            const dom = chart.getDom();
            const cardDom = dom?.parentElement;
            const computedStyle = cardDom ? window.getComputedStyle(cardDom) : null;
            const cardBgColor = computedStyle ? computedStyle.backgroundColor : (isDark ? 'oklch(0.145 0 0)' : 'oklch(1 0 0)');

            // Show legend and spacing temporarily for the screenshot
            const currentOption = chart.getOption();
            const currentBottom = currentOption.grid[0]?.bottom || 40;
            const currentTop = currentOption.grid[0]?.top || 20;
            const legendHeight = Math.ceil(items.length / 3) * 30 + 20; // Approx 30px per row + padding

            // Store original dimensions for pixel-perfect restoration
            const originalWidth = chart.getWidth();
            const originalHeight = chart.getHeight();

            // Set beautiful high-res 16:9 ratio for the exported image
            chart.resize({
                width: 1200,
                height: 675,
                silent: true
            });

            chart.setOption({
                grid: { 
                    top: 90, // Safe spacious header area (180px on canvas) to prevent overlapping
                    bottom: currentBottom + legendHeight 
                },
                legend: {
                    show: true,
                    bottom: 10,
                    left: 'center',
                    data: items.map(i => i.name),
                    formatter: (name) => {
                        const item = items.find(i => i.name === name);
                        return item ? `${tProduct(name)} (${tUnit(item.unit)})` : name;
                    },
                    textStyle: { color: isDark ? '#cacecc' : '#313533' }
                }
            });

            // Get Data URL (Raw)
            const rawUrl = chart.getDataURL({
                type: 'png',
                pixelRatio: 2, // 2400x1350 ultra-sharp export
                backgroundColor: cardBgColor // Perfectly matches the card's active theme background!
            });

            // Revert legend AND grid spacing
            chart.setOption({
                legend: { show: false },
                grid: { 
                    top: currentTop,
                    bottom: currentBottom 
                }
            });

            // Revert to original chart dimensions instantly
            chart.resize({
                width: originalWidth,
                height: originalHeight,
                silent: true
            });

            // Post-process for rounded corners and premium header logomark
            const addRoundedCorners = (url, radius = 20) => {
                return new Promise((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => {
                        const canvas = document.createElement('canvas');
                        const ctx = canvas.getContext('2d');
                        const w = img.width;
                        const h = img.height;
                        canvas.width = w;
                        canvas.height = h;

                        // Create rounded clipping path
                        ctx.beginPath();
                        ctx.moveTo(radius, 0);
                        ctx.lineTo(w - radius, 0);
                        ctx.quadraticCurveTo(w, 0, w, radius);
                        ctx.lineTo(w, h - radius);
                        ctx.quadraticCurveTo(w, h, w - radius, h);
                        ctx.lineTo(radius, h);
                        ctx.quadraticCurveTo(0, h, 0, h - radius);
                        ctx.lineTo(0, radius);
                        ctx.quadraticCurveTo(0, 0, radius, 0);
                        ctx.closePath();
                        ctx.clip();

                        // Draw image
                        ctx.drawImage(img, 0, 0);

                        // Add beautiful, premium logomark and brand in the top header
                        ctx.save();
                        
                        // Extract computed colors dynamically for the canvas drawing to match active theme perfectly
                        const textColor = computedStyle ? computedStyle.color : (isDark ? '#ffffff' : '#141517');
                        const primaryEl = document.querySelector('.text-primary') || document.querySelector('.bg-primary');
                        const themePrimaryColor = primaryEl 
                            ? (window.getComputedStyle(primaryEl).color || window.getComputedStyle(primaryEl).backgroundColor) 
                            : '#FD8F00';
                            
                        const subColor = textColor.includes('rgb') 
                            ? textColor.replace('rgb', 'rgba').replace(')', ', 0.6)') 
                            : (isDark ? 'rgba(255, 255, 255, 0.6)' : 'rgba(75, 85, 99, 0.75)');
                        const domainColor = textColor.includes('rgb')
                            ? textColor.replace('rgb', 'rgba').replace(')', ', 0.45)')
                            : (isDark ? 'rgba(255, 255, 255, 0.45)' : 'rgba(100, 116, 139, 0.45)');
                        
                        // Font scaling based on canvas width (respecting pixelRatio)
                        const baseSize = Math.max(14, Math.round(w * 0.015));
                        const padX = Math.max(24, Math.round(w * 0.035));
                        
                        // ECharts top grid space is 90px CSS, which is 180px canvas height (with pixelRatio=2)
                        const headerHeight = 90 * 2;
                        
                        // Row 1 layout parameters:
                        const logoX = padX;
                        const logoSize = Math.round(baseSize * 1.35); // Perfect balance of logo size
                        const logoY = 32; // Fixed spacing from top of canvas
                        const titleY = logoY + logoSize / 2; // Aligned with middle of logo
                        
                        // 1. Draw rounded rectangle for the Logomark (using dynamic primary brand color)
                        const r = Math.round(logoSize * 0.2);
                        ctx.beginPath();
                        ctx.moveTo(logoX + r, logoY);
                        ctx.lineTo(logoX + logoSize - r, logoY);
                        ctx.quadraticCurveTo(logoX + logoSize, logoY, logoX + logoSize, logoY + r);
                        ctx.lineTo(logoX + logoSize, logoY + logoSize - r);
                        ctx.quadraticCurveTo(logoX + logoSize, logoY + logoSize, logoX + logoSize - r, logoY + logoSize);
                        ctx.lineTo(logoX + r, logoY + logoSize);
                        ctx.quadraticCurveTo(logoX, logoY + logoSize, logoX, logoY + logoSize - r);
                        ctx.lineTo(logoX, logoY + r);
                        ctx.quadraticCurveTo(logoX, logoY, logoX + r, logoY);
                        ctx.closePath();
                        ctx.fillStyle = themePrimaryColor;
                        ctx.fill();

                        // 2. Draw white trending-up line inside the logomark (M20 70 L40 50 L60 65 L80 30 scaled)
                        ctx.beginPath();
                        ctx.moveTo(logoX + 0.2 * logoSize, logoY + 0.7 * logoSize);
                        ctx.lineTo(logoX + 0.4 * logoSize, logoY + 0.5 * logoSize);
                        ctx.lineTo(logoX + 0.6 * logoSize, logoY + 0.65 * logoSize);
                        ctx.lineTo(logoX + 0.8 * logoSize, logoY + 0.3 * logoSize);
                        ctx.strokeStyle = '#ffffff';
                        ctx.lineWidth = Math.max(2, Math.round(logoSize * 0.08));
                        ctx.lineCap = 'round';
                        ctx.lineJoin = 'round';
                        ctx.stroke();
                        
                        // 3. Draw Brand Name "দাম কত" (Row 1 - next to logo)
                        const textX = logoX + logoSize + Math.round(baseSize * 0.45);
                        
                        ctx.textAlign = 'left';
                        ctx.textBaseline = 'middle';
                        
                        const brandText1 = language === 'bn' ? 'দাম ' : 'Daam';
                        const brandText2 = language === 'bn' ? 'কত' : 'Koto';
                        
                        // Draw "দাম " / "Daam"
                        ctx.font = `bold ${Math.round(baseSize * 1.15)}px system-ui, -apple-system, sans-serif`;
                        ctx.fillStyle = textColor;
                        ctx.fillText(brandText1, textX, titleY);
                        
                        const width1 = ctx.measureText(brandText1).width;
                        
                        // Draw "কত" / "Koto" in brand orange/theme primary
                        ctx.fillStyle = themePrimaryColor;
                        ctx.fillText(brandText2, textX + width1, titleY);
                        
                        // 4. Draw Subtitle (Row 2 - below logo and title)
                        // Left-aligned with the logoX edge
                        const subtitleY = logoY + logoSize + Math.round(baseSize * 0.48);
                        
                        ctx.textAlign = 'left';
                        ctx.textBaseline = 'middle';
                        ctx.fillStyle = subColor;
                        ctx.font = `500 ${Math.round(baseSize * 0.65)}px system-ui, -apple-system, sans-serif`;
                        ctx.fillText(language === 'bn' ? 'বাংলাদেশ নিত্যপ্রয়োজনীয় পণ্যের মূল্য ট্র্যাকার' : 'Bangladeshi commodity price tracker', logoX, subtitleY);
                        
                        // 5. Draw Domain Name "daam.pro.bd" on the right side of the header (aligned with Row 1)
                        ctx.textAlign = 'right';
                        ctx.textBaseline = 'middle';
                        ctx.fillStyle = domainColor;
                        ctx.font = `500 ${Math.round(baseSize * 0.75)}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
                        ctx.fillText('daam.pro.bd', w - padX, titleY);
                        
                        // 6. Draw a subtle, sleek separator line separating header from the chart
                        ctx.beginPath();
                        ctx.moveTo(padX, headerHeight - 12);
                        ctx.lineTo(w - padX, headerHeight - 12);
                        ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)';
                        ctx.lineWidth = 1;
                        ctx.stroke();
                        
                        ctx.restore();

                        // Return blob
                        canvas.toBlob((blob) => {
                            if (blob) resolve(blob);
                            else reject(new Error('Canvas to Blob failed'));
                        }, 'image/png');
                    };
                    img.onerror = (e) => reject(e);
                    img.src = url;
                });
            };

            try {
                const blob = await addRoundedCorners(rawUrl);

                if (mode === 'copy') {
                    await navigator.clipboard.write([
                        new ClipboardItem({ 'image/png': blob })
                    ]);
                    toast.success(t('imageCopied'));
                } else {
                    // Trigger download
                    const newUrl = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.download = `price-chart-${new Date().toISOString().split('T')[0]}.png`;
                    link.href = newUrl;
                    link.click();
                    URL.revokeObjectURL(newUrl);
                    toast.success(t('imageDownload'));
                }
            } catch (err) {
                console.error("Failed to export image:", err);
                toast.error(t('imageExportFailed'));
            }
        },
        exportData: async (format, mode = 'download') => { // format: 'json' | 'csv' | 'xlsx', mode: 'download' | 'copy'
            if (!items.length || !processedData.length) {
                toast.error(t('noDataExport'));
                return;
            }

            // Prepare clean data for export
            const dataToExport = processedData.map(row => {
                const rowData = {
                    Date: translateDate(row.fullDate),
                    'Date (Short)': translateDate(row.dateShort),
                    'ISO Date': row.date,
                };
                items.forEach(item => {
                    const header = `${tProduct(item.name)} (${tUnit(item.unit)})`;
                    const val = row[item.name];
                    rowData[header] = (val !== undefined && val !== null)
                        ? (normTargets ? Math.round(getNormalizedPrice(val, item.unit, normTargets)) : val)
                        : '';
                });
                return rowData;
            });

            const filename = `price-data-${new Date().toISOString().split('T')[0]}`;
            const itemHeaders = items.map(i => `${tProduct(i.name)} (${tUnit(i.unit)})`);

            if (format === 'json') {
                const jsonString = JSON.stringify(dataToExport, null, 2);
                if (mode === 'copy') {
                    await navigator.clipboard.writeText(jsonString);
                    toast.success(t('jsonCopied'));
                } else {
                    const blob = new Blob([jsonString], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `${filename}.json`;
                    link.click();
                    toast.success(t('jsonDownload'));
                }
            } else if (format === 'csv') {
                const headers = ['Date', 'Date (Short)', 'ISO Date', ...itemHeaders];
                const keyMap = {
                    'Date': 'Date',
                    'Date (Short)': 'Date (Short)',
                    'ISO Date': 'ISO Date',
                };
                items.forEach(i => {
                    keyMap[`${tProduct(i.name)} (${tUnit(i.unit)})`] = `${tProduct(i.name)} (${tUnit(i.unit)})`;
                });

                const csvContent = [
                    headers.join(','),
                    ...dataToExport.map(row => headers.map(header => {
                        const val = row[header] !== undefined ? row[header] : '';
                        return JSON.stringify(val);
                    }).join(','))
                ].join('\n');

                if (mode === 'copy') {
                    await navigator.clipboard.writeText(csvContent);
                    toast.success(t('csvCopied'));
                } else {
                    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `${filename}.csv`;
                    link.click();
                    toast.success(t('csvDownload'));
                }
            } else if (format === 'xlsx') {
                if (mode === 'copy') {
                    // For Excel Copy, we copy TSV
                    const headers = ['Date', 'Date (Short)', 'ISO Date', ...itemHeaders];
                    const tsvContent = [
                        headers.join('\t'),
                        ...dataToExport.map(row => headers.map(header => {
                            const val = row[header] !== undefined ? row[header] : '';
                            return val;
                        }).join('\t'))
                    ].join('\n');
                    await navigator.clipboard.writeText(tsvContent);
                    toast.success(t('excelCopied'));
                } else {
                    const wb = new ExcelJS.Workbook();
                    const ws = wb.addWorksheet('Price Data');
                    const keys = Object.keys(dataToExport[0]);
                    ws.columns = keys.map(key => ({ header: key, key }));
                    ws.addRows(dataToExport);
                    const buf = await wb.xlsx.writeBuffer();
                    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `${filename}.xlsx`;
                    link.click();
                    URL.revokeObjectURL(url);
                }
            }
        }
    }));

    const fetchItemData = useCallback(async (item) => {
        if (dataCache.current.has(item.name)) {
            return dataCache.current.get(item.name);
        }
        // A variant may be sold by several stores, each with its own price series
        const series = item.series ?? [{ name: item.name }];
        const names = series.map(s => `'${s.name.replace(/'/g, "''")}'`).join(', ');
        const result = await runQuery(`
      SELECT date, name AS series, price 
      FROM 'prices/*.parquet' 
      WHERE name IN (${names}) 
      ORDER BY date ASC
    `);
        const formattedData = mergeSeriesRows(result, series, sources).map(r => ({
            date: r.date,
            price: r.price,
            dateShort: new Date(r.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
            fullDate: new Date(r.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
        }));
        dataCache.current.set(item.name, formattedData);
        return formattedData;
    }, [runQuery, sources]);

    const buildChartData = useCallback((itemNames) => {
        const dateMap = new Map();
        itemNames.forEach(name => {
            const itemData = dataCache.current.get(name);
            if (!itemData) return;
            itemData.forEach(point => {
                if (!dateMap.has(point.date)) {
                    dateMap.set(point.date, {
                        date: point.date,
                        dateShort: point.dateShort,
                        fullDate: point.fullDate
                    });
                }
                // Store RAW price in the chart data
                dateMap.get(point.date)[name] = point.price;
            });
        });
        return Array.from(dateMap.values()).sort((a, b) => new Date(a.date) - new Date(b.date));
    }, []);

    useEffect(() => {
        if (engineLoading) return;

        // Identify added/removed items
        // Simple logic: if items changed, re-fetch missing ones and rebuild
        const currentNames = new Set(items.map(i => i.name));

        // Check if we need to fetch anything
        const missing = items.filter(item => !dataCache.current.has(item.name));

        if (missing.length > 0) {
            const fetchAll = async () => {
                setLoading(true);
                for (const item of missing) {
                    setLoadingItem(item.name);
                    await fetchItemData(item);
                }
                setLoadingItem(null);
                setLoading(false);
                setChartData(buildChartData([...currentNames]));
            };
            fetchAll();
        } else {
            // Just rebuild if selection changed but data is cached
            setChartData(buildChartData([...currentNames]));
        }

    }, [items, engineLoading, fetchItemData, buildChartData]);



    // Normalization Effect - Processes data and shows spinner if it takes time
    useEffect(() => {
        if (!processedData.length) {
            setFinalChartData([]);
            setIsNormalizing(false);
            return;
        }

        // If no normalization, just use processedData
        if (!normTargets) {
            setFinalChartData(processedData);
            setIsNormalizing(false);
            return;
        }

        setIsNormalizing(true);

        // Defer calculation slightly to ensure spinner renders if thread blocks
        const id = setTimeout(() => {
            const normalized = processedData.map(d => {
                const entry = { ...d };
                items.forEach(item => {
                    const name = item.name;
                    if (d[name] !== undefined) {
                        entry[name] = getNormalizedPrice(d[name], item.unit, normTargets);
                    }
                    if (d[`${name}_ext`] !== undefined) {
                        entry[`${name}_ext`] = getNormalizedPrice(d[`${name}_ext`], item.unit, normTargets);
                    }
                });
                return entry;
            });

            setFinalChartData(normalized);
            setIsNormalizing(false);
        }, 100);

        return () => clearTimeout(id);
    }, [processedData, normTargets, items]);


    // Determine Colors
    const getItemColor = useCallback((itemName) => {
        if (colorAssignmentsRef.current.has(itemName)) {
            return colorAssignmentsRef.current.get(itemName);
        }
        // Switching size keeps the color of the item it replaced
        const previousName = items.find(i => i.name === itemName)?.previousName;
        if (colorAssignmentsRef.current.has(previousName)) {
            const inherited = colorAssignmentsRef.current.get(previousName);
            colorAssignmentsRef.current.set(itemName, inherited);
            return inherited;
        }
        const colorIndex = nextColorIndexRef.current % colors.length;
        const color = colors[colorIndex]?.stroke || '#3B82F6';
        colorAssignmentsRef.current.set(itemName, color);
        nextColorIndexRef.current++;
        return color;
    }, [colors, items]);

    // Calculate stats
    useEffect(() => {
        if (!filteredChartData.length || !items.length) {
            if (onStatsUpdate) onStatsUpdate([]);
            return;
        }
        const newStats = items.map((item) => {
            const prices = filteredChartData.map(d => d[item.name]).filter(p => p !== undefined);
            if (!prices.length) return null;
            const current = prices[prices.length - 1];
            const prev = prices.length > 1 ? prices[0] : current;
            return {
                name: item.name,
                color: getItemColor(item.name),
                current,
                min: Math.min(...prices),
                max: Math.max(...prices),
                change: current - prev
            };
        }).filter(Boolean);
        if (onStatsUpdate) onStatsUpdate(newStats);
    }, [filteredChartData, items, getItemColor, onStatsUpdate]);

    // ECharts Option Generation
    const option = useMemo(() => {
        const activeNames = items.map(i => i.name);

        const series = [];
        // eslint-disable-next-line react-hooks/refs
        activeNames.forEach(name => {
            const color = getItemColor(name);

            // Use data from finalChartData (pre-normalized)
            const mainData = finalChartData.map(d => d[name]);
            const extData = finalChartData.map(d => d[`${name}_ext`]);

            const validMainPointsCount = mainData.filter(v => v !== undefined && v !== null).length;
            const hasMainData = validMainPointsCount > 0;
            const hasExtData = extData.some(v => v !== undefined && v !== null);

            if (hasMainData) {
                // Main Line
                series.push({
                    id: name,
                    name: name,
                    type: 'line',
                    data: mainData,
                    itemStyle: {
                        color: color,
                        opacity: hoveredItem && hoveredItem !== name ? 0.2 : 1
                    },
                    lineStyle: {
                        width: 2,
                        opacity: hoveredItem && hoveredItem !== name ? 0.2 : 1 // Dim if not hovered from list
                    },
                    showSymbol: true,
                    symbol: 'circle',
                    symbolSize: validMainPointsCount === 1 ? 10 : 4,
                    showAllSymbol: validMainPointsCount === 1 || 'auto', // a lone point must be drawn
                    smooth: true,
                    animation: true, // Force animation
                    emphasis: {
                        scale: true,
                        itemStyle: {
                            borderWidth: 2,
                            borderColor: isDark ? '#2A2442' : '#fff'
                        }
                    },
                    // Area filling on specific hover or if active?
                    areaStyle: {
                        opacity: hoveredItem === name ? 0.2 : 0,
                        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                            { offset: 0, color: color },
                            { offset: 1, color: 'rgba(255, 255, 255, 0)' }
                        ])
                    },
                    connectNulls: true,
                    z: 2
                });
            }

            if (hasExtData) {
                // Extended Line (Dashed)
                series.push({
                    id: `${name}_ext`,
                    name: `${name}_ext`,
                    type: 'line',
                    data: extData,
                    itemStyle: { color: color },
                    lineStyle: {
                        type: 'dashed',
                        opacity: hoveredItem && hoveredItem !== name ? 0.1 : 0.5, // Dim even more if not focused
                        width: 2
                    },
                    showSymbol: false,
                    smooth: false,
                    animation: true, // Force animation here too
                    connectNulls: false,
                    z: 1,
                    silent: true,
                    emphasis: { disabled: true }
                });
            }
        });

        // Add a vertical markLine for the selected date on the first series
        const selectedRow = finalChartData.find(row => row.date === selectedDate);
        const selectedDateShort = selectedRow?.dateShort;

        if (series.length > 0) {
            const firstSeries = series.find(s => !s.id.endsWith('_ext')) || series[0];
            if (selectedDateShort) {
                firstSeries.markLine = {
                    symbol: ['none', 'none'],
                    silent: true,
                    animation: false, // Turn off slide-up entry animation to prevent sluggish artifacts
                    label: {
                        show: true,
                        position: 'end',
                        formatter: t('selected'),
                        fontSize: 10,
                        color: isDark ? '#cacecc' : '#313533',
                        backgroundColor: isDark ? '#2a2442' : '#f1f5f9',
                        padding: [2, 4],
                        borderRadius: 4
                    },
                    lineStyle: {
                        color: isDark ? '#a78bfa' : '#8b5cf6', // purple indicator line
                        width: 1.5,
                        type: 'dashed'
                    },
                    data: [
                        { xAxis: translateDate(selectedDateShort) }
                    ]
                };
            } else {
                // Explicitly clear markLine by setting empty data array
                firstSeries.markLine = {
                    data: []
                };
            }
        }

        const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
        const xAxisMode = getEffectiveResolution();

        return {
            grid: {
                left: isMobile ? 6 : 20,
                right: isMobile ? 6 : 20,
                top: 20,
                bottom: xAxisMode === 'detailed' ? 60 : 40,
                containLabel: true,
                borderColor: '#f1f5f9',
                show: true,
                borderWidth: 0 // Hide border, just use splitLines
            },
            tooltip: {
                show: !isMobile,
                trigger: 'axis',
                confine: true,
                backgroundColor: isDark ? 'oklch(0.205 0 0 / 0.95)' : 'oklch(0.97 0 0 / 0.95)',
                borderRadius: 12,
                borderWidth: 0,
                padding: 12,
                textStyle: { color: isDark ? 'oklch(0.985 0 0)' : 'oklch(0.145 0 0)' },
                extraCssText: isDark
                    ? 'box-shadow: 0 10px 15px -3px oklch(0 0 0 / 0.5);'
                    : 'box-shadow: 0 10px 15px -3px oklch(0 0 0 / 0.1);',
                axisPointer: {
                    type: 'line', // Ensure we use a line
                    lineStyle: {
                        color: isDark ? 'oklch(0.795 0.184 86.047)' : 'oklch(0.852 0.199 91.936)',
                        width: 1,
                        type: 'dashed',
                        opacity: 0.4
                    },
                    animation: false // Disable animation to prevent "glitching" or lagging behind cursor
                },
                formatter: (params) => {
                    if (!params.length) return '';
                    const dateIndex = params[0].dataIndex;
                    const dateItem = finalChartData[dateIndex];
                    if (!dateItem) return '';

                    let html = `<div class="font-medium text-muted-foreground mb-2">${translateDate(dateItem.fullDate)}</div>`;

                    // Filter and sort items by price (highest first)
                    const sortedParams = params
                        .filter(p => !p.seriesName.endsWith('_ext') && p.value !== undefined)
                        .sort((a, b) => b.value - a.value);

                    sortedParams.forEach(p => {
                        const color = p.color;
                        const value = Math.round(p.value);
                        const name = p.seriesName;
                        const item = items.find(i => i.name === name);

                        // Get unit label (normalized if active)
                        let unitLabel = item?.unit || '';
                        if (normTargets && item) {
                            const parsed = parseUnit(item.unit);
                            unitLabel = getTargetUnitLabel(parsed.type, normTargets[parsed.type], item.unit);
                        }

                        // Use the ref directly for instant, lag-free bolding
                        const isHighlighted = name === hoveredItem || name === localHoveredRef.current;

                        html += `
                        <div class="flex items-center justify-between gap-4 text-sm ${isHighlighted ? 'scale-105 origin-left' : ''} transition-all duration-200">
                            <div class="flex items-center gap-2 min-w-0">
                                <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background-color:${color}; box-shadow: ${isHighlighted ? `0 0 8px ${color}` : 'none'}"></span>
                                <span class="truncate ${isHighlighted ? 'font-bold text-foreground' : 'font-medium text-muted-foreground'}">${tProduct(name)}:</span>
                            </div>
                            <div class="flex items-center gap-1 shrink-0">
                                <span class="font-bold ${isHighlighted ? 'text-foreground' : 'text-foreground'}">৳${formatPrice(value)}</span>
                                <span class="text-[10px] opacity-70 ${isHighlighted ? 'font-bold' : ''}">/${tUnit(unitLabel)}</span>
                            </div>
                        </div>
                    `;
                    });
                    return html;
                }
            },
            xAxis: {
                type: 'category',
                data: finalChartData.map(d => translateDate(d.dateShort)), // Translate short dates
                boundaryGap: false,
                axisLine: { show: false },
                axisTick: { show: false },
                axisLabel: {
                    color: '#7a8580',
                    interval: 'auto', // Let ECharts decide density
                    formatter: (value) => {
                        return value.replace(' ', '\n');
                    },
                    fontSize: 11
                },
                splitLine: { show: false }
            },
            yAxis: {
                type: 'value',
                scale: true, // Auto-scale
                axisLine: { show: false },
                axisTick: { show: false },
                splitLine: { show: true, lineStyle: { color: isDark ? '#145252' : '#adebeb' } },
                axisLabel: {
                    formatter: (value) => {
                        return `৳${formatPrice(value)}`;
                    },
                    color: '#7a8580',
                    fontSize: 12
                }
            },
            series: series,
            animationDuration: 1500, // Slower entrance animation
            animationDurationUpdate: 0, // Instant updates to prevent axis sliding/morphing
            animationEasing: 'cubicOut',
            animationEasingUpdate: 'cubicOut', // Smooth updates
        };
    }, [items, finalChartData, getItemColor, hoveredItem, getEffectiveResolution, isDark, normTargets, selectedDate, formatPrice, t, tProduct, tUnit, translateDate]);


    // Manual Option Management for 'replaceMerge'
    // We use this to ensure that adding/removing items animates correctly (new items grow in, removed items fade out)
    // and avoids "ghost" series or full re-renders.
    const optionRef = useRef(option);
    useEffect(() => {
        optionRef.current = option;
        const chart = echartsRef.current?.getEchartsInstance();
        if (chart && option) {
            chart.setOption(option, {
                replaceMerge: ['series'],
                // NOT merge: false (we want to merge, but replace series list)
            });
        }
    }, [option]);

    // Helper for dropdown text
    const getDensityLabel = () => {
        if (resolution === 'auto') {
            const effective = getEffectiveResolution();
            // Capitalize effective
            const cap = effective.charAt(0).toUpperCase() + effective.slice(1);
            return `Auto (${cap})`;
        }
        // Capitalize first letter
        return resolution.charAt(0).toUpperCase() + resolution.slice(1);
    };

    if (loading && items.length > 0 && chartData.length === 0) {
        return (
            <div className="h-[500px] flex flex-col items-center justify-center bg-muted rounded-2xl border border-border transition-colors duration-300">
                <Loader2 className="w-8 h-8 text-primary animate-spin mb-2" />
                <span className="text-sm text-muted-foreground">{loadingItem ? `Loading ${loadingItem}...` : 'Loading...'}</span>
            </div>
        );
    }

    if (items.length > 0 && chartData.length === 0 && !loading) {
        return (
            <div className="h-[500px] flex flex-col items-center justify-center bg-muted rounded-2xl border border-border text-red-400 transition-colors duration-300">
                <AlertCircle className="w-8 h-8 mb-2" />
                <span className="text-sm">No history found.</span>
            </div>
        );
    }

    if (items.length === 0) return null;

    return (
        <div className="bg-muted p-3 md:p-6 rounded-2xl shadow-sm border border-border relative transition-colors duration-300">
            {isNormalizing && (
                <div className="absolute inset-0 z-20 bg-muted/40 backdrop-blur-[2px] flex items-center justify-center rounded-2xl animate-in fade-in duration-300">
                    <div className="bg-muted px-6 py-4 rounded-2xl shadow-2xl border border-border flex flex-col items-center gap-3">
                        <Loader2 className="w-10 h-10 text-primary animate-spin" />
                        <span className="text-sm font-bold text-foreground">Normalizing Units...</span>
                        <span className="text-xs text-muted-foreground">Applying custom quantities</span>
                    </div>
                </div>
            )}
            {loadingItem && chartData.length > 0 && (
                <div className="absolute top-4 right-4 flex items-center gap-2 bg-primary/10 text-primary px-3 py-1.5 rounded-full text-xs font-medium z-10 animate-pulse">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Adding {loadingItem}...
                </div>
            )}

            {/* Header */}
            {/* DESKTOP CONTROLS HEADER (hidden on mobile) */}
            <div className="hidden md:flex flex-wrap justify-between items-center mb-6 gap-4">

                {/* Left Side: Density & Aggregation */}
                <div className="flex items-center gap-4">

                    {/* Density Dropdown (MOVED LEFT) */}
                    <div className="flex items-center gap-2">
                        <Tooltip content={
                            resolution === 'auto' ? 'Frequency adjusts based on range' :
                                resolution === 'daily' ? 'One point per day' :
                                    resolution === 'weekly' ? 'One point per week' :
                                        resolution === 'monthly' ? 'One point per month' :
                                            'One point per year'
                        }>
                            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider cursor-help border-b border-dashed border-border">Density:</span>
                        </Tooltip>

                        <div className="relative">
                            <button
                                onClick={() => setIsDensityOpen(!isDensityOpen)}
                                onBlur={() => setTimeout(() => setIsDensityOpen(false), 200)}
                                className="flex items-center gap-2 bg-background border border-border text-foreground text-sm rounded-lg hover:border-ring hover:bg-accent px-3 py-1.5 active:scale-[0.96] transition-transform duration-200 w-32 justify-between"
                            >
                                <span className="truncate">{getDensityLabel()}</span>
                                <ChevronDown size={14} className="text-muted-foreground flex-shrink-0" />
                            </button>

                            {/* Custom Dropdown Menu */}
                            {isDensityOpen && (
                                <div className="absolute top-full left-0 mt-1 w-32 bg-muted rounded-lg shadow-xl border border-border py-1 z-20 animate-in fade-in slide-in-from-top-2 duration-200">
                                    {['auto', 'daily', 'weekly', 'monthly', 'yearly'].map(opt => (
                                        <button
                                            key={opt}
                                            onClick={() => {
                                                setResolution(opt);
                                                setIsDensityOpen(false);
                                            }}
                                            className={`w-full text-left px-3 py-2 text-sm hover:bg-accent transition-colors ${resolution === opt ? 'text-primary font-medium bg-accent' : 'text-foreground'}`}
                                        >
                                            {opt === 'auto' ? 'Auto' : opt.charAt(0).toUpperCase() + opt.slice(1)}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Aggregation (MOVED RIGHT OF DENSITY) */}
                    {getEffectiveResolution() !== 'daily' && (
                        <div className="flex bg-background rounded-lg p-1">
                            {['avg', 'min', 'max'].map(mode => (
                                <Tooltip key={mode} content={mode === 'avg' ? 'Average Price' : mode === 'min' ? 'Lowest Price' : 'Highest Price'}>
                                    <button
                                        onClick={() => setAggregation(mode)}
                                        className={`px-3 py-1 text-xs font-medium rounded-md active:scale-[0.96] transition-transform duration-200 ${aggregation === mode
                                            ? 'bg-primary text-primary-foreground shadow-sm ring-1 ring-ring'
                                            : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                                            }`}
                                    >
                                        {mode === 'avg' ? 'Avg' : mode === 'min' ? 'Low' : 'High'}
                                    </button>
                                </Tooltip>
                            ))}
                        </div>
                    )}

                </div>

                {/* Right Side: Date Range */}
                <div className="flex items-center gap-2 bg-background rounded-2xl px-3 py-2 border border-border">
                    <Calendar className="w-4 h-4 text-primary flex-shrink-0" />
                    <Tooltip content="Select start date">
                        <DateInput
                            value={startDate}
                            onChange={(e) => setStartDate(e.target.value)}
                            label="Start date"
                            max={endDate}
                        />
                    </Tooltip>
                    <span className="text-muted-foreground text-sm font-medium">to</span>
                    <Tooltip content="Select end date">
                        <DateInput
                            value={endDate}
                            onChange={(e) => setEndDate(e.target.value)}
                            label="End date"
                            min={startDate}
                            max={today}
                        />
                    </Tooltip>
                </div>

            </div>

            {/* MOBILE CONTROLS HEADER (shown only on mobile) */}
            <div className="md:hidden flex justify-between items-center mb-6 gap-2">
                {/* Density Pill Button */}
                <div className="relative">
                    <button
                        onClick={() => setIsDensityOpen(!isDensityOpen)}
                        className="flex items-center gap-1.5 bg-muted border border-border text-foreground text-xs font-bold rounded-2xl hover:bg-accent px-3 py-2 active:scale-[0.96] transition-all shadow-sm"
                    >
                        <span>Density: {resolution === 'auto' ? 'Auto' : resolution.charAt(0).toUpperCase() + resolution.slice(1)}</span>
                        <Settings size={12} className="text-muted-foreground" />
                    </button>

                    {/* Mobile Density Dropdown Overlay */}
                    {isDensityOpen && (
                        <div className="absolute top-full left-0 mt-1.5 w-36 bg-card rounded-2xl shadow-2xl border border-border py-1.5 z-30 animate-in fade-in slide-in-from-top-2 duration-200">
                            {['auto', 'daily', 'weekly', 'monthly', 'yearly'].map(opt => (
                                <button
                                    key={opt}
                                    onClick={() => {
                                        setResolution(opt);
                                        setIsDensityOpen(false);
                                    }}
                                    className={`w-full text-left px-4 py-2 text-xs font-semibold hover:bg-accent transition-colors ${resolution === opt ? 'text-primary bg-accent' : 'text-foreground'}`}
                                >
                                    {opt === 'auto' ? 'Auto' : opt.charAt(0).toUpperCase() + opt.slice(1)}
                                </button>
                            ))}
                        </div>
                    )}
                </div>

                {/* Aggregation (Inline on mobile if resolution is not daily) */}
                {getEffectiveResolution() !== 'daily' && (
                    <div className="flex bg-background border border-border rounded-xl p-0.5">
                        {['avg', 'min', 'max'].map(mode => (
                            <button
                                key={mode}
                                onClick={() => setAggregation(mode)}
                                className={`px-2 py-1 text-[10px] font-bold rounded-lg transition-all ${aggregation === mode
                                    ? 'bg-primary text-primary-foreground shadow-sm'
                                    : 'text-muted-foreground hover:text-foreground'
                                    }`}
                            >
                                {mode === 'avg' ? 'Avg' : mode === 'min' ? 'Low' : 'High'}
                            </button>
                        ))}
                    </div>
                )}

                {/* Mobile Date Range Pill Button */}
                <div className="relative">
                    <button
                        onClick={() => setIsMobileDatePickerOpen(!isMobileDatePickerOpen)}
                        className="flex items-center gap-1.5 bg-muted border border-border text-foreground text-xs font-bold rounded-2xl hover:bg-accent px-3 py-2 active:scale-[0.96] transition-all shadow-sm"
                    >
                        <Calendar size={12} className="text-primary animate-pulse" />
                        <span>{(() => {
                            if (!startDate) return '';
                            const parts = startDate.split('-');
                            return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0].substring(2)}` : startDate;
                        })()} - {(() => {
                            if (!endDate) return '';
                            const parts = endDate.split('-');
                            return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0].substring(2)}` : endDate;
                        })()}</span>
                    </button>

                    {/* Mobile Date Range Picker Overlay */}
                    {isMobileDatePickerOpen && (
                        <div className="absolute top-full right-0 mt-1.5 bg-card rounded-2xl shadow-2xl border border-border p-4 z-30 flex flex-col gap-3.5 animate-in fade-in slide-in-from-top-2 duration-200 min-w-[220px]">
                            <div className="flex flex-col gap-1">
                                <span className="text-[9px] font-bold text-muted-foreground uppercase tracking-wider">Start Date</span>
                                <DateInput
                                    value={startDate}
                                    onChange={(e) => setStartDate(e.target.value)}
                                    label="Start date"
                                    max={endDate}
                                />
                            </div>
                            <div className="flex flex-col gap-1">
                                <span className="text-[9px] font-bold text-muted-foreground uppercase tracking-wider">End Date</span>
                                <DateInput
                                    value={endDate}
                                    onChange={(e) => setEndDate(e.target.value)}
                                    label="End date"
                                    min={startDate}
                                    max={today}
                                />
                            </div>
                            <button
                                onClick={() => setIsMobileDatePickerOpen(false)}
                                className="mt-1 w-full bg-primary text-primary-foreground font-bold py-1.5 px-3 rounded-xl text-xs active:scale-[0.96] transition-all shadow-sm hover:opacity-90"
                            >
                                Apply Range
                            </button>
                        </div>
                    )}
                </div>
            </div>

            <div className="h-[200px] md:h-[400px] w-full">
                <ReactECharts
                    ref={echartsRef}
                    option={{}} // Controlled manually via useEffect
                    style={{ height: '100%', width: '100%' }}
                    onChartReady={(chart) => {
                        // The chart finishes initializing late; apply the newest option, not
                        // the one from the render that mounted it (which may have no data yet)
                        chart.setOption(optionRef.current, { replaceMerge: ['series'] });

                        // Register canvas click on zrender
                        chart.getZr().on('click', (params) => {
                            const zrX = params.event?.zrX ?? params.event?.offsetX ?? params.offsetX;
                            const zrY = params.event?.zrY ?? params.event?.offsetY ?? params.offsetY;
                            const pointInPixel = [zrX, zrY];

                            if (chart.containPixel('grid', pointInPixel)) {
                                const pointInData = chart.convertFromPixel('grid', pointInPixel);
                                const xIndex = Math.round(pointInData[0]);
                                const data = finalChartDataRef.current;
                                if (xIndex >= 0 && xIndex < data.length) {
                                    const dateItem = data[xIndex];
                                    onDateSelectRef.current?.(dateItem.date);
                                }
                            }
                        });
                    }}
                    onEvents={{
                        'mousemove': (params) => {
                            const chart = echartsRef.current?.getEchartsInstance();
                            if (!chart) return;

                            const pointInPixel = [params.event.zrX, params.event.zrY];
                            if (chart.containPixel('grid', pointInPixel)) {
                                const pointInData = chart.convertFromPixel('grid', pointInPixel);
                                const xIndex = Math.round(pointInData[0]);
                                const mousePrice = pointInData[1];

                                if (xIndex >= 0 && xIndex < finalChartData.length) {
                                    let closestName = null;
                                    let minDiff = Infinity;

                                    items.forEach(item => {
                                        const row = finalChartData[xIndex];
                                        if (!row) return;

                                        // Data in finalChartData is already normalized
                                        const displayPrice = row[item.name] !== undefined ? row[item.name] : row[`${item.name}_ext`];
                                        if (displayPrice === undefined || displayPrice === null) return;

                                        const diff = Math.abs(displayPrice - mousePrice);

                                        // Use a small bias to prefer current hover if distances are nearly identical
                                        const bias = (item.name === localHoveredRef.current) ? 0.95 : 1.0;

                                        if (diff * bias < minDiff) {
                                            minDiff = diff;
                                            closestName = item.name;
                                        }
                                    });

                                    // Update Ref immediately - no React re-render needed for tooltip bolding
                                    localHoveredRef.current = closestName;

                                    if (closestName !== hoveredItemRef.current) {
                                        setHoveredItem?.(closestName);
                                    }
                                }
                            } else {
                                localHoveredRef.current = null;
                                if (hoveredItemRef.current !== null) {
                                    setHoveredItem?.(null);
                                }
                            }
                        },
                        'globalout': () => {
                            localHoveredRef.current = null;
                            if (hoveredItemRef.current !== null) {
                                setHoveredItem?.(null);
                            }
                        }
                    }}
                />
            </div>

            {/* Footer Info */}
            <div className="mt-4 flex justify-between items-center text-xs text-muted-foreground border-t border-border/50 pt-3">
                <p>{items.length} item{items.length > 1 ? 's' : ''} active</p>
                <p>{finalChartData.length} data points shown</p>
            </div>

        </div>
    );
});

export default PriceChartECharts;
