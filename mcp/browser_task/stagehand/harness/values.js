export function isRecord(value) {
    return typeof value === "object" && value !== null;
}
export function safeJson(value) {
    try {
        return JSON.stringify(value);
    } catch  {
        return undefined;
    }
}
export function stringifyError(value) {
    if (!value) return "";
    if (value instanceof Error) return value.message;
    if (typeof value === "string") return value;
    return safeJson(value) ?? String(value);
}
export function clip(value, maxLength) {
    return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}
export function toFiniteNumber(value) {
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
}
export function isTokenCount(value) {
    return (typeof value === "number" && Number.isFinite(value) || typeof value === "string" && value.trim().length > 0 && Number.isFinite(Number(value))) && Number(value) >= 0;
}
export function positiveInteger(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}
